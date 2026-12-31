import assert from "node:assert/strict";
import test from "node:test";
import { createScrape, ensureAccessToken, fetchAllAccounts, loadValidAccounts } from "../lib/heyreach.js";

const jwt = (secondsLeft) =>
  `h.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + secondsLeft })).toString("base64url")}.s`;
let run = 0;

// login(attempt) and api(token, attempt) return [status, body].
function setup(t, { login = () => [200, null], api = () => [200, { result: [] }], lifetime = 86_400 } = {}) {
  run += 1;
  process.env.HEYREACH_EMAIL = "me@example.test";
  process.env.HEYREACH_PASSWORD = `password-${run}`; // New credentials reset the shared login.
  const calls = { logins: 0, api: [] };
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (String(input).endsWith("/Authenticate")) {
      calls.logins += 1;
      const [status, body] = login(calls.logins);
      const token = `${jwt(lifetime)}${calls.logins}`;
      return new Response(JSON.stringify(body || { result: { accessToken: token } }), { status });
    }
    const token = init.headers.Authorization;
    calls.api.push(token);
    const [status, body] = api(token, calls.api.length);
    return new Response(JSON.stringify(body), { status });
  });
  return calls;
}

const refused = (message) => [500, { success: false, error: { message } }];

test("one login is shared, also by requests at the same time", async (t) => {
  const calls = setup(t);
  await Promise.all([ensureAccessToken(), ensureAccessToken(), loadValidAccounts()]);
  await loadValidAccounts();
  assert.equal(calls.logins, 1);
});

test("a token that is about to expire is replaced", async (t) => {
  const calls = setup(t, { lifetime: 60 });
  await ensureAccessToken();
  await ensureAccessToken();
  assert.equal(calls.logins, 2);
});

for (const [name, answer] of [
  ["a locked account", refused("The user account has been locked out.")],
  ["a wrong password", refused("Login failed! Invalid user name or password")],
  ["HTTP 401", [401, {}]],
]) {
  test(`stops after one refusal: ${name}`, async (t) => {
    const calls = setup(t, { login: () => answer });
    await assert.rejects(Promise.all([ensureAccessToken(), loadValidAccounts()]), /will not try again/);
    await assert.rejects(ensureAccessToken(), /restart the app and the worker/);
    assert.equal(calls.logins, 1);

    process.env.HEYREACH_PASSWORD += "-corrected";
    await assert.rejects(ensureAccessToken());
    assert.equal(calls.logins, 2, "changed credentials are tried");
  });
}

test("a temporary problem is not a refusal", async (t) => {
  const answers = [
    [503, {}],
    [429, { error: { message: "Too many requests" } }],
    refused("An internal error occurred during your request!"),
  ];
  const calls = setup(t, { login: (attempt) => answers[attempt - 1] || [200, null] });
  for (let index = 0; index < answers.length; index += 1) {
    await assert.rejects(ensureAccessToken(), (error) => !error.message.includes("not try again"));
  }
  assert.ok(await ensureAccessToken());
  assert.equal(calls.logins, 4);
});

test("logs in again once when HeyReach ends the session early", async (t) => {
  const calls = setup(t, { api: (_token, attempt) => (attempt === 1 ? [401, {}] : [200, { result: [] }]) });
  const token = await ensureAccessToken();
  await fetchAllAccounts({ token });
  assert.equal(calls.logins, 2);
  assert.notEqual(calls.api[0], calls.api[1]);
  await loadValidAccounts();
  assert.equal(calls.logins, 2);
});

test("does not keep logging in when requests stay unauthorized or forbidden", async (t) => {
  const calls = setup(t, { api: () => [401, {}] });
  await assert.rejects(loadValidAccounts(), /401/);
  assert.equal(calls.logins, 2);
  const forbidden = setup(t, { api: () => [403, {}] });
  await assert.rejects(loadValidAccounts(), /403/);
  assert.equal(forbidden.logins, 1);
});

test("the request saved in the job log has no working token", async (t) => {
  const calls = setup(t, { api: () => [200, { result: { id: 5 } }] });
  const token = await ensureAccessToken();
  let logged;
  await createScrape({
    token, linkedinAccountId: 1, searchUrl: "u", productName: "p", orgUnitId: "1",
    onCurl: (details) => { logged = JSON.stringify(details); },
  });
  assert.ok(!logged.includes(token));
  assert.match(logged, /\[hidden\]/);
  assert.equal(calls.api[0], `Bearer ${token}`);
});
