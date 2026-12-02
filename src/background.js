// The toolbar icon opens popup.html (see manifest.json). Importing a wallet needs a file picker, which closes a popup,
// so the first run opens the full page instead.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") chrome.tabs.create({ url: chrome.runtime.getURL("wallet.html#import") });
});
