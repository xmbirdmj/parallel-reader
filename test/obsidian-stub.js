// Minimal obsidian module stub so core modules can run under Node in tests.
export class Notice {
  constructor() {}
}
export class Modal {
  constructor() {}
}
export class TFile {}
export const normalizePath = (p) => p;
export const requestUrl = async () => {
  throw new Error("network calls are not available in tests");
};
