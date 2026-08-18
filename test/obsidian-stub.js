// Minimal obsidian module stub so the full bundle can load under Node in tests.
class Base {
  constructor(..._args) {}
}
export class Plugin extends Base {
  constructor(app, manifest) {
    super();
    this.app = app;
    this.manifest = manifest;
  }
  addCommand() { return {}; }
  addRibbonIcon() {}
  addSettingTab() {}
  registerView() {}
  registerEvent() {}
  registerDomEvent() {}
  registerCommands() {}
  addStatusBarItem() { return { setText() {}, show() {}, hide() {}, addClass() {}, onclick: null }; }
  async loadData() { return null; }
  async saveData() {}
}
export class PluginSettingTab extends Base {}
export class Setting extends Base {}
export class Modal extends Base {}
export class FuzzySuggestModal extends Base {}
export class Notice extends Base {}
export class Menu extends Base {}
export class Component extends Base {
  load() {}
  unload() {}
}
export class ItemView extends Base {}
export class TFile extends Base {}
export class TFolder extends Base {}
export class Editor extends Base {}
export const MarkdownRenderer = { render: async () => {} };
export const setIcon = () => {};
export const normalizePath = (p) => p;
export const requestUrl = async () => {
  throw new Error("network calls are not available in tests");
};
