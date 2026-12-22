# Findings: list overviews get exponentially slower with each file change

## Problem

With a list-style overview of a large folder open, Obsidian becomes very slow and uses a lot of CPU as files change. The question was also whether a Rust core would help.

## Investigation

- The test folder has about 1,400 visible files and folders, which is small. Data volume doesn't explain the slowness.
- The released 0.5.4 bundle was run in Node with a stub Obsidian API and stub DOM, using the shape of the real folder. One file event was fired at a time, spaced past the 300 ms debounce.
- The same run was repeated on a scratch copy of the bundle, changed only to register the listener once.

| File event | Renders, 0.5.4 | Elements built, 0.5.4 | Renders, listener registered once |
|---|---|---|---|
| 1 | 1 | 2,127 | 1 |
| 5 | 16 | 34,032 | 1 |
| 8 | 128 | 272,256 | 1 |
| 10 | 512 | 1,089,024 | 1 |

Event 10 used about 2.5 s of CPU with the stub DOM. That excludes style, layout and paint.

The same thing was then measured in a separate Obsidian 1.13.7 with a synthetic vault of about 1,400 files and folders, before and after the fix. Counts start at 2 because Obsidian also renders the overview in the note's hidden editing view. CPU is for the whole window.

| File change, list style | Before | After |
|---|---|---|
| 1st | 2 renders, 94 ms | 2 renders, 95 ms |
| 5th | 32 renders, 813 ms | 2 renders, 62 ms |
| 8th | 256 renders, 4,594 ms | 2 renders, 79 ms |
| Next one, outside the folder | 512 renders, 10,000 ms | 0 renders, 31 ms |

Ruled out: a loop of the plugin rewriting its own note. Obsidian 1.15.1's `vault.process` skips the write when the text is unchanged.

## Root Cause(s)

**Main cause: `src/styles/List.ts:91`.** `renderListOverview` registers a new `vault-change` listener on every render and never removes the previous ones. Every listener has its own debounce (`List.ts:83`), so they don't merge. Each one renders the whole list and registers another, so the count doubles with each separate burst of file changes.

```mermaid
flowchart LR
    A[File created, renamed or deleted] --> B[Every registered listener fires]
    B --> C[Each one rebuilds the whole list]
    C --> D[Each rebuild registers another listener]
    D -->|count has doubled| A
```

Closing the note discards the listeners, so the slowdown resets when it is reopened. The explorer style is not affected: it removes its old listener before rendering (`src/styles/FileExplorer.ts:50`). The bug is also in upstream `main`.

**Smaller contributing costs**

- `src/FolderOverview.ts:238`: an open overview re-renders for any file event in the vault, including events outside its folder.
- `src/FolderOverview.ts:698`: `sortFiles` creates a new `Intl.Collator` for every folder, on every render.
- `src/utils/functions.ts:49`: when "auto update links" is on, each burst of changes reads every indexed overview note twice (`hasOverviewYaml`, then `getOverviews`), all at once, and rebuilds every link list. The setting was off in the vault examined, so this isn't the current cause.

## Recommended Fix

1. Register the list style's `vault-change` listener once per overview.
2. Ignore file events outside the overview's folder, and reuse one collator.
3. Optionally, make the background link update read each note once, skip overviews the change can't affect, and process notes in small batches.

A Rust core is not recommended. The work is mostly building page elements, which WebAssembly can only do by calling back into JavaScript, and the file tree already lives in Obsidian's JavaScript memory. It would add complexity without fixing the doubling.
