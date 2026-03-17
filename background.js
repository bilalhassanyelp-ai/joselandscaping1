// Background Service Worker
console.log('Yelp Ultra Scraper background loaded');

// Listen for messages from content scripts
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'photoProgress') {
    console.log(`Photo progress: ${request.current}/${request.total}`);
    
    // Forward to popup if it's open
    chrome.runtime.sendMessage({
      action: 'logUpdate',
      message: `📸 Processing photo ${request.current}/${request.total}`
    }).catch(() => {
      // Popup might be closed
    });
  } else if (request.action === 'photoComplete') {
    console.log(`Photo scraping complete: ${request.count} photos`);
    
    chrome.runtime.sendMessage({
      action: 'logUpdate',
      message: `\n✅ Photo scraping complete! Downloaded CSV with ${request.count} photos.`
    }).catch(() => {});
  }
  
  return true;
});

// Handle installation
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('Yelp Ultra Scraper installed');
  } else if (details.reason === 'update') {
    console.log('Yelp Ultra Scraper updated');
  }
});
