// Клик по значку открывает окно загрузчика во вкладке: вкладка, в отличие от
// всплывающего окна, не закрывается посреди загрузки.
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('app.html') });
});
