function contactResponseReady_(response) {
  const headers=response.getHeaders();
  const types=Object.keys(headers).filter(k=>k.toLowerCase()==='content-type');
  return types.length===1 && htmlResponse(response.getResponseCode(),headers[types[0]]) &&
    contactReady(response.getContentText());
}
