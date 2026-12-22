/**
 * Regression test: a list overview must render once per relevant vault change.
 *
 * Usage: node scratch/test_list-overview-render-doubling.js <path to a built main.js>
 *
 * Runs the built plugin with a stub Obsidian API and DOM, and made-up files. The path is
 * required because the main.js in the repo is only rebuilt for a release, so it can be older
 * than the source.
 */
const Module = require('module');
const path = require('path');

if (!process.argv[2]) {
	console.error('Usage: node scratch/test_list-overview-render-doubling.js <built main.js>');
	process.exit(2);
}

/** Longer than the plugin's 300 ms render debounce. */
const SETTLE_MS = 380;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts how often a rendered overview's list was emptied, which happens once per render. */
let renders = 0;

/** The few HTMLElement members the list style uses. */
class FakeElement {
	constructor(tag, cls = '') {
		this.tag = tag;
		this.cls = cls;
		this.childNodes = [];
		this.childNodes.item = (i) => this.childNodes[i];
		this.parentElement = null;
		this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
	}
	createEl(tag, options) {
		const child = new FakeElement(tag, options?.cls);
		child.parentElement = this;
		this.childNodes.push(child);
		return child;
	}
	createDiv(options) { return this.createEl('div', options); }
	empty() {
		if (this.tag === 'ul' && this.parentElement?.cls === 'folder-overview') renders++;
		this.childNodes.length = 0;
	}
	addEventListener() {}
	toggleClass() {}
	/** Names shown in the rendered list, at any depth. Buttons aren't entries. */
	names() {
		if (this.tag === 'button') return [];
		return [this.innerText, ...this.childNodes.flatMap((c) => c.names())].filter(Boolean);
	}
}

class TAbstractFile {}
class TFile extends TAbstractFile {}
class TFolder extends TAbstractFile {}
class Plugin { constructor(app) { this.app = app; } }
class MarkdownRenderChild { constructor(el) { this.containerEl = el; } }

const obsidian = new Proxy({
	TAbstractFile, TFile, TFolder, Plugin, MarkdownRenderChild,
	parseYaml: JSON.parse, stringifyYaml: JSON.stringify, debounce: (f) => f,
}, {
	// Everything else is only extended or constructed, so an empty class will do.
	get: (target, key) => (key === '__esModule' ? false : target[key] ??= class {}),
});
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'obsidian' ? obsidian : load.call(this, request, ...rest);
};
global.window = global;
global.MutationObserver = class { observe() {} };

/** An in-memory vault that fires events the way Obsidian does. */
class FakeVault {
	constructor() {
		this.files = new Map();
		this.listeners = [];
		this.addFolder('/');
	}
	on(name, callback) {
		const ref = { name, callback };
		this.listeners.push(ref);
		return ref;
	}
	off(name, callback) {
		this.listeners = this.listeners.filter((l) => l.name !== name || l.callback !== callback);
	}
	offref(ref) { this.listeners = this.listeners.filter((l) => l !== ref); }
	fire(name, ...args) { this.listeners.filter((l) => l.name === name).forEach((l) => l.callback(...args)); }
	getAbstractFileByPath(p) { return this.files.get(p) ?? null; }
	getAllLoadedFiles() { return [...this.files.values()]; }
	async process(file, edit) { edit(''); }
	add(entry, p) {
		entry.path = p;
		entry.name = path.posix.basename(p);
		if (entry instanceof TFile) entry.basename = path.posix.basename(p, '.md');
		this.files.set(p, entry);
		if (p !== '/') {
			const parentPath = path.posix.dirname(p);
			entry.parent = this.files.get(parentPath === '.' ? '/' : parentPath);
			entry.parent.children.push(entry);
		}
		return entry;
	}
	addFolder(p) { return this.add(Object.assign(new TFolder(), { children: [] }), p); }
	addFile(p) {
		return this.add(Object.assign(new TFile(), {
			extension: 'md', stat: { ctime: 0, mtime: 0 },
		}), p);
	}
	detach(entry) {
		this.files.delete(entry.path);
		entry.parent.children.splice(entry.parent.children.indexOf(entry), 1);
	}
	create(p) { this.fire('create', this.addFile(p)); }
	delete(p) { const f = this.files.get(p); this.detach(f); this.fire('delete', f); }
	rename(from, to) {
		const f = this.files.get(from);
		this.detach(f);
		this.add(f, to);
		this.fire('rename', f, from);
	}
}

const bundle = require(path.resolve(process.argv[2]));
const OverviewPlugin = bundle.default ?? bundle;

/** Builds a small vault and opens a note in it that holds a list overview of `folderPath`. */
async function openOverview(folderPath, overrides = {}) {
	const vault = new FakeVault();
	['Work', 'Work/Alpha', 'Work/Beta', 'Work2'].forEach((p) => vault.addFolder(p));
	['Work/index.md', 'Work/note 10.md', 'Work/note 2.md', 'Work/Alpha/a.md', 'Work2/other.md', 'top.md']
		.forEach((p) => vault.addFile(p));
	const app = {
		vault, plugins: { getPlugin: () => null }, metadataCache: { getFileCache: () => null },
		workspace: { onLayoutReady: (f) => f(), getLeavesOfType: () => [] },
	};
	const plugin = new OverviewPlugin(app, {});
	plugin.app = app;
	const yaml = {
		id: 'test', folderPath, title: '', showTitle: false, depth: 3,
		includeTypes: ['folder', 'markdown'], style: 'list', sortBy: 'name', sortByAsc: true,
		showEmptyFolders: true, showFolderNotes: true, autoSync: true, useActualLinks: false,
		...overrides,
	};
	plugin.settings = { defaultOverviewSettings: yaml, globalSettings: { autoUpdateLinks: false } };
	const el = new FakeElement('div').createEl('div');
	const children = [];
	await plugin.handleOverviewBlock(JSON.stringify(yaml), el, {
		sourcePath: 'Work/index.md', addChild: (child) => children.push(child),
	});
	await sleep(20);
	return { vault, el, close: () => children.forEach((child) => child.onunload()) };
}

/** Runs `change` and returns how many renders it caused. */
async function rendersFor(change) {
	renders = 0;
	change();
	await sleep(SETTLE_MS);
	return renders;
}

let failures = 0;
/** Prints a pass/fail line and remembers failures for the exit code. */
function check(name, actual, expected) {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures++;
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}

(async () => {
	const { vault, el, close } = await openOverview('Work');
	check('sorts folders first and numbers naturally', el.names(), ['Alpha', 'a', 'Beta', 'note 2', 'note 10']);

	const perChange = [];
	for (let i = 0; i < 10; i++) perChange.push(await rendersFor(() => vault.create(`Work/new ${i}.md`)));
	check('10 separate changes render once each', perChange, Array(10).fill(1));
	check('a burst of changes renders once', await rendersFor(() => {
		for (let i = 0; i < 5; i++) vault.create(`Work/burst ${i}.md`);
	}), 1);

	check('delete inside renders', await rendersFor(() => vault.delete('Work/new 0.md')), 1);
	check('rename inside renders', await rendersFor(() => vault.rename('Work/new 1.md', 'Work/renamed.md')), 1);
	check('the new name is shown', el.names().includes('renamed'), true);
	check('move in renders', await rendersFor(() => vault.rename('top.md', 'Work/Alpha/top.md')), 1);
	check('the moved note is shown', el.names().includes('top'), true);
	check('move out renders', await rendersFor(() => vault.rename('Work/Alpha/top.md', 'top.md')), 1);
	check('the moved note is gone', el.names().includes('top'), false);

	check('a change outside does not render', await rendersFor(() => vault.create('elsewhere.md')), 0);
	check('a folder with the same prefix does not render', await rendersFor(() => vault.create('Work2/x.md')), 0);

	close();
	check('closing the note removes its vault listeners', vault.listeners.length, 0);

	const root = await openOverview('/');
	check('a vault-root overview renders for any change', await rendersFor(() => root.vault.create('Work2/y.md')), 1);
	const implicit = await openOverview('');
	check('an empty folder path means the note\'s own folder',
		[await rendersFor(() => implicit.vault.create('Work/z.md')), await rendersFor(() => implicit.vault.create('z.md'))], [1, 0]);
	const manual = await openOverview('Work', { autoSync: false });
	check('auto-sync off never renders', await rendersFor(() => manual.vault.create('Work/z.md')), 0);

	console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
	process.exit(failures ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
