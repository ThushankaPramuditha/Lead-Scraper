import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
  describeGoLoginError,
  describeGoLoginLaunchFailure,
  describeSearchLoadFailure,
} from "../lib/gologin-errors.js";

test("reads the message from a WebSocket ErrorEvent without leaking the token", () => {
  const event = {
    message: "Unexpected server response: 403",
    target: { url: "wss://cloudbrowser.gologin.com/connect?token=secret" },
  };
  assert.equal(describeGoLoginError(event), "Unexpected server response: 403");
  assert.equal(describeGoLoginError(new Error("boom")), "boom");
  assert.equal(describeGoLoginError({}), "unknown GoLogin error");
  assert.equal(
    describeGoLoginError(new Error("failed wss://x/connect?token=secret&profile=1")),
    "failed wss://x/connect?token=[redacted]&profile=1",
  );
});

test("reads GoLogin's reason for refusing a launch", async (t) => {
  let body = "";
  let requests = 0;
  const server = http.createServer();
  server.on("upgrade", (_request, socket) => {
    requests += 1;
    socket.end(
      `HTTP/1.1 400 Bad Request\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const options = {
    token: "secret",
    profileId: "p1",
    endpoint: `http://127.0.0.1:${server.address().port}/connect`,
  };
  const refused = { message: "Unexpected server response: 400" };

  body = JSON.stringify({ error: "Proxy Error. HTTP 407 Proxy Authentication Required" });
  assert.match(
    await describeGoLoginLaunchFailure(refused, options),
    /proxy on this GoLogin profile rejected its login.*HTTP 407/,
  );
  body = JSON.stringify({ error: "Bad token secret at http://user:pass@proxy:1" });
  const redacted = await describeGoLoginLaunchFailure(refused, options);
  assert.match(redacted, /Bad token/);
  assert.doesNotMatch(redacted, /secret|user:pass/);
  body = "<html>not json</html>";
  assert.equal(await describeGoLoginLaunchFailure(refused, options), refused.message);

  // Other failures must not trigger a second connection.
  assert.equal(await describeGoLoginLaunchFailure(new Error("timed out"), options), "timed out");
  assert.equal(requests, 3);
});

test("says which page LinkedIn showed instead of the search", () => {
  const cases = [
    ["https://www.linkedin.com/checkpoint/challenge/x?token=secret", /log in or pass a check/],
    ["https://www.linkedin.com/sales/login", /log in or pass a check/],
    ["https://www.linkedin.com/sales/contract-chooser?redirect=x", /Choose the Sales Navigator account/],
    ["https://www.linkedin.com/premium/products/", /active Sales Navigator licence/],
    ["https://www.linkedin.com/sales/search/people?query=private", /did not run the search/],
  ];
  for (const [url, hint] of cases) {
    const message = describeSearchLoadFailure({ url, title: "Page" });
    assert.match(message, hint);
    assert.ok(message.includes(new URL(url).pathname));
    assert.doesNotMatch(message, /secret|private|redirect=/);
  }
  assert.match(describeSearchLoadFailure({}), /an unknown page/);
});
