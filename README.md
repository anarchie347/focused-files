# Focused Files

A second file explorer tab that shows only the files and folders you pick.

- **Add:** right-click a file or folder in the normal Explorer (or an editor tab) and choose **Add to Focused Files**. Multi-select works.
- **Remove:** hover over a top-level item and click the **x**. This only removes it from the list; the file on disk is untouched.
- **Open:** click it. Right-click for Open to the Side, Reveal in Explorer and Copy Path.

The list is saved per workspace in VS Code's own storage, so nothing is written to your repository.




# Installing

This repository is not currently available on the marketplace. To install it, clone the repository then run `npx @vscode/vsce package`, then open the extensions tab in VSCode, install from VSIX and select the vsix file generated
