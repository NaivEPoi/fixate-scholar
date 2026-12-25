// When a document won't load, find out what the server actually answered and do
// what the browser itself would have done, instead of ending on an error.
//
// The viewer re-fetches a document the browser was about to navigate to, and
// the two are not the same request. What goes wrong in between, each one seen
// in test/loadmatrix.mjs:
//
//   * The address ends in .pdf and is a web page: a repository's file view, a
//     wiki's file page, a sign-in or bot check in front of the file. The
//     interception has to act on the address alone (service-worker.mjs, rule
//     203), so the viewer is handed HTML. The tab goes to the page itself.
//   * The server advertises Range requests and answers them wrongly: the whole
//     file again, a redirect to another host, a dropped connection. PDF.js
//     gives the document up for one bad part. It is opened again in one piece.
//   * A passing failure (a 503, a dropped connection). It is asked again.
//   * The server refuses anything but a real document request, which only the
//     browser can make. The browser gets the document, in its own viewer. (A
//     server that wants the Referer of the page the link was on stays out of
//     reach: the browser drops it on the way from https to an extension page.)
//
// Nothing here runs unless PDF.js has already failed, so a document that loads
// costs nothing, and every step is bounded: at most three questions, one
// reopening, one hand-over per failure (the worker keeps the last from looping).

/** PDF.js and every other reader accept a header within the first kilobyte. */
const HEAD_BYTES = 1024;
/** Before each question to a server that failed: at once, then waiting. */
const RETRY_DELAYS = [0, 800, 2500];
const PROBE_TIMEOUT = 20000;

const isHtml = (type) => /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(type || "");

/**
 * What an answer means for the reader:
 *   "pdf"   the document is there; the failure was in how it was fetched
 *   "page"  only a navigation can go on from here (a web page, a refusal)
 *   "busy"  no real answer yet; worth asking again (status 0: no connection)
 *   "other" a real answer that is no document: nothing to do but say so
 */
export function verdict({ status, type, head }) {
  if ((status === 200 || status === 206) && (head || "").includes("%PDF-")) return "pdf";
  if (!status || status === 408 || status === 425 || status >= 500) return "busy";
  if (status === 401 || status === 403 || isHtml(type)) return "page";
  return "other";
}

/** Ask for the document as PDF.js does, and read only its first bytes. */
export async function probeDocument(url, fetchFn = fetch, timeout = PROBE_TIMEOUT) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  try {
    const res = await fetchFn(url, { credentials: "same-origin", signal: abort.signal });
    let head = "";
    if (res.ok && res.body) {
      const reader = res.body.getReader();
      const latin1 = new TextDecoder("latin1");
      while (head.length < HEAD_BYTES) {
        const { value, done } = await reader.read();
        if (done) break;
        head += latin1.decode(value.subarray(0, HEAD_BYTES), { stream: true });
      }
    }
    return { status: res.status, type: res.headers.get("content-type") || "", head };
  } catch {
    return { status: 0, type: "", head: "" };
  } finally {
    clearTimeout(timer);
    abort.abort(); // the rest of the body is not wanted
  }
}

/**
 * Get past one failed load. Every effect is passed in, so the decisions can be
 * tested without a browser. Resolves to what became of it:
 * "opened" | "handed-over" | "failed" | "superseded" (the reader has moved on).
 */
export async function recoverLoad({ probe, reopen, handOver, stillWanted, wait }) {
  let answer = null;
  let kind = "busy";
  for (const delay of RETRY_DELAYS) {
    if (delay) await wait(delay);
    if (!stillWanted()) return "superseded";
    answer = await probe();
    kind = verdict(answer);
    if (kind !== "busy") break;
  }
  if (!stillWanted()) return "superseded";
  if (kind === "pdf") return (await reopen()) ? "opened" : "failed";
  // Still busy after every try, but with a page to show for it: an old-style
  // bot check answers 503 and lets only a navigation through.
  if (kind === "page" || (kind === "busy" && isHtml(answer.type)))
    return (await handOver()) ? "handed-over" : "failed";
  return "failed";
}

/**
 * Wire recovery to the viewer. `onFailed(url)` is called when a load is lost
 * for good, with the address of the document that failed.
 */
export function installLoadRecovery(app, { documentUrl, onFailed }) {
  const seen = new WeakSet(); // loading tasks already dealt with
  let reopened = null; // the task recovery itself started, never recovered again
  let reopening = false; // ...on its way: it can fail before the loop below has seen it

  async function onLoadError() {
    const task = app.pdfLoadingTask;
    if (!task || seen.has(task)) return;
    seen.add(task);
    const own = reopening;
    let reason = await task.promise.then(() => null, (e) => e);
    if (app.pdfLoadingTask !== task) return;
    if (!reason) {
      // The document opened and its pages did not (the first one unreadable,
      // or lost with a bad byte range). Pages that are there mean the error was
      // an earlier document's, which this one has replaced.
      reason = await Promise.resolve(app.pdfViewer?.pagesPromise).then(() => null, (e) => e ?? new Error("no pages"));
      if (app.pdfLoadingTask !== task) return;
      if (!reason) {
        seen.delete(task);
        return;
      }
    }
    const failedUrl = app.url;
    const url = documentUrl();
    // Only the document this tab was opened for, over http(s). A dropped file
    // has nobody to ask again, a file: URL fails for one known reason, and a
    // password prompt the reader closed is an answer, not a failure.
    const recoverable =
      !own &&
      task !== reopened &&
      reason.name !== "PasswordException" &&
      /^https?:/i.test(url || "") &&
      sameDocument(failedUrl, url);
    if (!recoverable) {
      onFailed(failedUrl);
      return;
    }
    const outcome = await recoverLoad({
      probe: () => probeDocument(url),
      stillWanted: () => app.pdfLoadingTask === task,
      wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      reopen: async () => {
        let settled = false;
        reopening = true;
        const opening = app.open({ url, disableRange: true })
          .then(() => true, () => false)
          .finally(() => { settled = true; });
        // open() closes the failed document first; the new task is there once
        // it has. Its own failure comes back through onLoadError, as final.
        while (!settled && (app.pdfLoadingTask === task || !app.pdfLoadingTask)) {
          await new Promise((r) => setTimeout(r, 0));
        }
        reopened = app.pdfLoadingTask;
        reopening = false;
        return opening;
      },
      handOver: async () => {
        const reply = await chrome.runtime.sendMessage({ type: "fx-hand-over", url }).catch(() => null);
        if (!reply?.ok) return false; // or a background worker from before this message
        if (app.pdfLoadingTask !== task) { // another document meanwhile: stay with it
          chrome.runtime.sendMessage({ type: "fx-hand-over", stay: true }).catch(() => {});
          return true;
        }
        // replace(): this page was never what the reader asked for, and left in
        // the history it would send every Back straight forward again. By way of
        // leave.html, never from here: this page may read every site, so the
        // browser sends its navigations with SameSite=Strict cookies, and any
        // web page could send a tab here to have that done for it.
        window.location.replace(`${chrome.runtime.getURL("viewer/leave.html")}#${encodeURIComponent(url + window.location.hash)}`);
        return true;
      },
    });
    if (outcome === "failed" && task === app.pdfLoadingTask) onFailed(url);
  }

  app.eventBus.on("documenterror", onLoadError);
  // A load can fail before anything here is listening.
  app.pdfLoadingTask?.promise.catch(onLoadError);
}

/** PDF.js keeps the canonical form of the address it was given. */
function sameDocument(a, b) {
  try {
    const x = new URL(a), y = new URL(b);
    x.hash = y.hash = "";
    return x.href === y.href;
  } catch {
    return false;
  }
}
