export function authFailure(text) {
  return text.match(/\b(?:401 unauthorized|status 401|unauthorized|not logged in|please log in|login required|authentication failed|authentication required|not signed in|sign in required|(?:please\s+)?run\s+['"`]?agy login|agy login['"`]?\s+to\s+(?:sign|log)\s+in|invalid api key|api key not found|no credentials)\b/i)?.[0].toLowerCase() ?? '';
}
