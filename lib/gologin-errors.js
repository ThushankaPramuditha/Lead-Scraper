import http from "node:http";
import https from "node:https";

const CLOUD_BROWSER_URL = "https://cloudbrowser.gologin.com/connect";

// A refused WebSocket rejects with an ErrorEvent, which is not an Error and
// stringifies to "[object Object]". Its target also holds the connection URL,
// including the API token, so only ever read the message from it.
export function describeGoLoginError(error) {
  const message = [error?.message, error?.error?.message, error?.reason]
    .find((value) => typeof value === "string" && value.trim());
  const text = message || (typeof error === "string" && error.trim()) || "unknown GoLogin error";

  return text.replace(/([?&]token=)[^&\s"']+/gi, "$1[redacted]");
}

// The WebSocket client drops the body of a refused connection, and that is where
// GoLogin puts the reason. Repeat the handshake once to read it.
function readRefusalReason({ token, profileId, endpoint, timeoutMs }) {
  return new Promise((resolve) => {
    const url = new URL(endpoint);
    url.searchParams.set("token", token);
    url.searchParams.set("profile", profileId);
    const request = (url.protocol === "http:" ? http : https).get(url, {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("gologin-refusal-").toString("base64"),
      },
    });
    const finish = (reason) => {
      clearTimeout(timer);
      resolve(reason);
      request.destroy();
    };
    const timer = setTimeout(() => finish(""), timeoutMs);

    request.on("error", () => finish(""));
    // Accepted this time, so there is no reason to read.
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      finish("");
    });
    request.on("response", (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body = (body + chunk).slice(0, 4000);
      });
      response.on("error", () => finish(""));
      response.on("end", () => {
        try {
          const { error, message } = JSON.parse(body);
          finish([error, message].find((value) => typeof value === "string") || "");
        } catch {
          finish("");
        }
      });
    });
  });
}

/**
 * Describe a failed cloud launch, including GoLogin's own reason when it refused
 * the connection. Release the cloud profile after calling this, not before.
 */
export async function describeGoLoginLaunchFailure(
  error,
  { token, profileId, endpoint = CLOUD_BROWSER_URL, timeoutMs = 20_000 },
) {
  const message = describeGoLoginError(error);

  if (!/unexpected server response/i.test(message)) {
    return message;
  }

  const reason = describeGoLoginError(
    (await readRefusalReason({ token, profileId, endpoint, timeoutMs })) || message,
  )
    .replaceAll(token, "[redacted]")
    .replace(/\/\/[^\s/@]+@/g, "//[redacted]@")
    .slice(0, 300);

  if (/proxy/i.test(reason) && /\b407\b/.test(reason)) {
    return `The proxy on this GoLogin profile rejected its login. Update the proxy username and password in GoLogin, then retry. (${reason})`;
  }
  if (/proxy/i.test(reason)) {
    return `The proxy on this GoLogin profile is not working. Check it in GoLogin, then retry. (${reason})`;
  }

  return reason;
}

/** Explain where LinkedIn sent the browser when no search request was seen. */
export function describeSearchLoadFailure({ url, title } = {}) {
  let location = "an unknown page";
  let path = "";

  try {
    const parsed = new URL(url);
    path = parsed.pathname;
    // The query string can hold the full search or redirect tokens.
    location = `${parsed.host}${path}`;
  } catch {
    // Keep the generic location.
  }

  let hint = "Open the search in this GoLogin profile to see what LinkedIn shows.";
  if (/\/checkpoint|\/authwall|\/uas\/|\/login/.test(path)) {
    hint = "LinkedIn wants this profile to log in or pass a check. Do that in GoLogin, then retry.";
  } else if (/^\/sales\/contract-chooser/.test(path)) {
    hint = "Choose the Sales Navigator account in this GoLogin profile, then retry.";
  } else if (/^\/(premium|sales\/?$)/.test(path)) {
    hint = "Confirm this GoLogin profile has an active Sales Navigator licence.";
  } else if (/^\/sales\/search\/people/.test(path)) {
    hint = "The search page opened but did not run the search. The page may be slow, or the search link may be broken.";
  }

  return `LinkedIn did not run the Sales Navigator search. The browser ended on ${location}${
    title ? ` ("${String(title).slice(0, 120)}")` : ""
  }. ${hint}`;
}
