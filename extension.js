const vscode = require('vscode');

const STORAGE_KEY = 'focusedFiles.roots';
const HIDDEN = new Set(['.git', '.svn', '.hg', '.DS_Store', 'Thumbs.db']);
const REFRESH_DELAY_MS = 300;

const { FileType, TreeItemCollapsibleState } = vscode;

const nameOf = (uri) => uri.path.split('/').filter(Boolean).pop() || uri.path;
const parentOf = (uri) => vscode.Uri.joinPath(uri, '..');
const byFolderThenName = (a, b) =>
  Number(b.isDir) - Number(a.isDir) ||
  nameOf(a.uri).localeCompare(nameOf(b.uri), undefined, { numeric: true });

class FocusedFilesProvider {
  constructor(state) {
    this.state = state;
    this.roots = state.get(STORAGE_KEY, []); // URI strings
    this.nodes = new Map(); // id -> node; keeps node identity stable across refreshes
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
    this.pendingDirs = new Set();
    this.timer = undefined;
  }

  // ---- The saved list -------------------------------------------------

  async setRoots(roots) {
    this.roots = [...new Set(roots)];
    await this.state.update(STORAGE_KEY, this.roots);
    this.refresh();
  }

  add(uris) {
    return this.setRoots([...this.roots, ...uris.map(String)]);
  }

  remove(uris) {
    const gone = new Set(uris.map(String));
    return this.setRoots(this.roots.filter((root) => !gone.has(root)));
  }

  // Keep the list pointing at the right place when things are renamed in VS Code.
  async renamed(files) {
    const updated = this.roots.map((root) => {
      for (const { oldUri, newUri } of files) {
        if (root === String(oldUri)) return String(newUri);
        if (root.startsWith(oldUri + '/')) return newUri + root.slice(String(oldUri).length);
      }
      return root;
    });
    if (updated.some((root, i) => root !== this.roots[i])) await this.setRoots(updated);
  }

  // ---- Refreshing -----------------------------------------------------

  refresh() {
    this.changed.fire(undefined);
  }

  // Something was created or deleted. Batch these up and reload only the
  // affected folders, so a big build doesn't hammer the tree.
  diskChanged(uri) {
    if (this.roots.includes(String(uri))) this.pendingDirs.add('');
    this.pendingDirs.add(String(parentOf(uri)));
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      const dirs = this.pendingDirs;
      this.pendingDirs = new Set();
      if (dirs.has('')) return this.refresh();
      for (const node of this.nodes.values()) {
        if (node.loaded && dirs.has(String(node.uri))) this.changed.fire(node);
      }
    }, REFRESH_DELAY_MS);
  }

  dispose() {
    clearTimeout(this.timer);
    this.changed.dispose();
  }

  // ---- Tree -----------------------------------------------------------

  node(root, uri, props) {
    // The same file can appear twice (picked itself, and inside a picked folder),
    // so the id includes which root it is under.
    const id = `${root}|${uri}`;
    const node = this.nodes.get(id) ?? { id, root, uri };
    this.nodes.set(id, node);
    return Object.assign(node, { isDir: false, isRoot: false, missing: false }, props);
  }

  async getChildren(parent) {
    if (!parent) {
      const nodes = await Promise.all(
        this.roots.map(async (root) => {
          const uri = vscode.Uri.parse(root);
          try {
            const { type } = await vscode.workspace.fs.stat(uri);
            return this.node(root, uri, { isRoot: true, isDir: Boolean(type & FileType.Directory) });
          } catch {
            // Gone for now, e.g. on another git branch. Keep it in the list.
            return this.node(root, uri, { isRoot: true, missing: true });
          }
        })
      );
      return nodes.sort(byFolderThenName);
    }

    parent.loaded = true;
    let entries;
    try {
      entries = await vscode.workspace.fs.readDirectory(parent.uri);
    } catch {
      return [];
    }
    return entries
      .filter(([name]) => !HIDDEN.has(name))
      .map(([name, type]) =>
        this.node(parent.root, vscode.Uri.joinPath(parent.uri, name), {
          isDir: Boolean(type & FileType.Directory), // bitmask: also true for symlinked folders
        })
      )
      .sort(byFolderThenName);
  }

  getTreeItem(node) {
    const item = new vscode.TreeItem(
      nameOf(node.uri),
      node.isDir ? TreeItemCollapsibleState.Collapsed : TreeItemCollapsibleState.None
    );
    item.id = node.id;
    item.resourceUri = node.uri; // gives us theme icons and git colours
    item.iconPath = node.isDir ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    item.tooltip = node.uri.fsPath;
    item.contextValue = (node.isRoot ? 'root-' : '') + (node.missing ? 'missing' : node.isDir ? 'folder' : 'file');

    if (node.isRoot) {
      // Show where it lives, to tell apart e.g. several "Makefile"s.
      const relative = vscode.workspace.asRelativePath(node.uri);
      item.description = relative.split('/').slice(0, -1).join('/');
    }
    if (node.missing) {
      item.description = 'not found';
      item.iconPath = new vscode.ThemeIcon('warning');
    } else if (!node.isDir) {
      item.command = { command: 'vscode.open', title: 'Open', arguments: [node.uri] };
    }
    return item;
  }
}

function activate(context) {
  const provider = new FocusedFilesProvider(context.workspaceState);
  const watcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);

  const command = (name, run) => vscode.commands.registerCommand(`focusedFiles.${name}`, run);

  context.subscriptions.push(
    provider,
    watcher,
    watcher.onDidCreate((uri) => provider.diskChanged(uri)),
    watcher.onDidDelete((uri) => provider.diskChanged(uri)),
    vscode.workspace.onDidRenameFiles((event) => provider.renamed(event.files)),

    vscode.window.createTreeView('focusedFiles.tree', {
      treeDataProvider: provider,
      showCollapseAll: true,
      canSelectMany: true,
    }),

    // From a menu we get the clicked item plus the whole selection;
    // from the command palette we get nothing, so use the open file.
    command('add', async (uri, selection) => {
      const active = vscode.window.activeTextEditor?.document.uri;
      const uris = Array.isArray(selection) && selection.length ? selection : [uri ?? active];
      const usable = uris.filter((u) => u instanceof vscode.Uri && u.scheme !== 'untitled');
      if (!usable.length) {
        vscode.window.showInformationMessage('Open a saved file first, or right-click one in the Explorer.');
        return;
      }
      await provider.add(usable);
    }),
    command('remove', (node, selection) =>
      provider.remove((selection ?? [node]).filter((n) => n.isRoot).map((n) => n.uri))
    ),
    command('refresh', () => provider.refresh()),
    command('openToSide', (node) =>
      vscode.commands.executeCommand('vscode.open', node.uri, vscode.ViewColumn.Beside)
    ),
    command('reveal', (node) => vscode.commands.executeCommand('revealInExplorer', node.uri)),
    command('copyPath', (node, selection) =>
      vscode.env.clipboard.writeText((selection ?? [node]).map((n) => n.uri.fsPath).join('\n'))
    )
  );
}

module.exports = { activate };
