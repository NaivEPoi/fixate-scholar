// Sent here by load-recovery.mjs with the address after the "#". See leave.html
// for why this is a page of its own.
{
  let url = null;
  try {
    url = new URL(decodeURIComponent(location.hash.slice(1)));
  } catch { /* not an address */ }
  if (url && /^https?:$/.test(url.protocol)) {
    addEventListener("DOMContentLoaded", () => {
      const link = document.getElementById("go");
      link.href = url.href;
      link.textContent = url.href;
    });
    // "null" is what makes the detour worth taking. Without it (the page loaded
    // outside its sandbox) the reader's own click is needed.
    if (self.origin === "null") location.replace(url.href);
  }
}
