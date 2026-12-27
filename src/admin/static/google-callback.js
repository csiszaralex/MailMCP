// Sends the answer of Google on at once (see pages/google-callback.ts). The CSP allows no inline script (D70).
// The theme cookie is SameSite=Strict, so the server did not get it: the browser came here from another site.
const theme = /(?:^|; )theme=(light|dark)(?:;|$)/.exec(document.cookie)?.[1];
if (theme) document.documentElement.dataset.theme = theme;

// The address holds the code: neither the history nor a Referer header may keep it.
history.replaceState(null, '', location.pathname);
const form = document.querySelector('form');
form.submit();
// A second request would find the sign-in used up.
form.querySelector('button').disabled = true;
