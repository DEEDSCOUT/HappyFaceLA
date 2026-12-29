export async function assertWorkerContact(page, htmlResponse, contactReady) {
  if(!htmlResponse(page.status,page.headers.get('content-type')) || !contactReady(await page.text())) throw Error('contact unavailable');
}
