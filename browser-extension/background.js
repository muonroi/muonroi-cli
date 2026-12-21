chrome.action.onClicked.addListener(async (tab) => {
  try {
    if (!tab.id || tab.incognito || !/^https?:\/\//.test(tab.url || "")) {
      await chrome.action.setBadgeText({ tabId: tab.id, text: "N/A" });
      await chrome.action.setTitle({ tabId: tab.id, title: "Select a regular HTTP or HTTPS page." });
      return;
    }
    const url = chrome.runtime.getURL(`panel.html#${tab.id}`);
    const [existing] = await chrome.runtime.getContexts({ documentUrls: [url] });
    if (existing) {
      await chrome.windows.update(existing.windowId, { focused: true });
      return;
    }
    await chrome.windows.create({ type: "popup", width: 416, height: 595, url });
  } catch (err) {
    console.error("[browser] opening tab controls failed", err.message);
  }
});
