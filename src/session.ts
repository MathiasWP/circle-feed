// Who is signed in. The GitHub token stays in this browser.

const KEY = 'github-token';

export const getToken = () => localStorage.getItem(KEY);
export const saveToken = (token: string) => localStorage.setItem(KEY, token);
export const forgetToken = () => localStorage.removeItem(KEY);

const MESSAGES: Record<string, string> = {
  access_denied: 'Sign-in was cancelled.',
  no_keys: 'Sign-in is not set up on this site yet: GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are missing.',
  no_client_id: 'Sign-in is not set up on this site yet: GITHUB_CLIENT_ID is missing.',
  no_client_secret: 'Sign-in is not set up on this site yet: GITHUB_CLIENT_SECRET is missing.',
};

/** Finishes sign-in if GitHub just sent the visitor back here. Returns a message if it failed. */
export async function finishSignIn(): Promise<string | null> {
  const query = new URLSearchParams(location.search);
  const code = query.get('code');
  const error = query.get('error');
  if (!code && !error) return null;

  history.replaceState(null, '', '/'); // the code works once, so keep it out of the address
  if (error) return MESSAGES[error] ?? 'GitHub could not sign you in. Try again.';

  try {
    const response = await fetch('/auth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, state: query.get('state') }),
    });
    const result = await response.json();
    if (!response.ok) return result.error;
    saveToken(result.token);
    return null;
  } catch {
    return 'Could not finish signing in. Try again.';
  }
}
