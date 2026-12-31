// Adds a current position to a LinkedIn profile through LinkedIn's SDUI write
// endpoint, driven through a GoLogin (Orbita) cloud browser.
//
// Ported from scripts/add-position.mjs. The title and headline are fixed by
// product decision rather than being per-run options.
import { GologinApi } from "gologin";
import { randomUUID } from "node:crypto";

import { requireEnv } from "./env.js";
import { describeGoLoginLaunchFailure } from "./gologin-errors.js";

export const POSITION_TITLE = "Customer Support Representative";
export const POSITION_HEADLINE =
  "Research Analyst at Tech Review. Reviews for tomorrow's user";

const EMPLOYMENT = "20";
const LOCATION = "Remote";
const LOCATION_TYPE = "LocationType_REMOTE";
const MEM = "MemoryNamespace";
const DEFAULT_TIMEOUT_MS = 4 * 60 * 1000;

/**
 * Use the current month so the newly-added company becomes the profile's first
 * current position. Sales Navigator's "Following your company" filter has no
 * company id of its own; LinkedIn resolves it from that primary position.
 * day:0 gives the request month precision.
 */
export function positionStartDate(reference = new Date()) {
  return {
    year: reference.getFullYear(),
    month: reference.getMonth() + 1,
    day: 0,
  };
}

function buildFields({ companyName, orgId, headline, start }) {
  const P = `auto-binding-${randomUUID()}ProfilePositionForm`;

  // [payloadFieldName, stateKeySuffix (null = unprefixed literal key), value, protoCase, literalKey]
  const fields = [
    ["allowProfileEditBroadcasts", "allowProfileEditBroadcasts", false, "expression"],
    ["title", "title", POSITION_TITLE, "stringValue"],
    ["employmentType", "employmentType", EMPLOYMENT, "stringValue"],
    ["isCompanyRequired", "companyRequired", false, "booleanValue"],
    [
      "organizationEntityId",
      "organizationEntityId",
      { type: "bigint", value: String(orgId) },
      "signedLongValue",
    ],
    ["organizationId", "organizationId", orgId, "intValue"],
    ["companyName", "companyName", companyName, "stringValue"],
    [
      "startDate",
      "startDate",
      { $type: "proto.sdui.common.Date", ...start },
      "dateValue",
    ],
    ["endDate", "endDate", { $type: "proto.sdui.common.Date", ...start }, "dateValue"],
    ["description", "description", "", "stringValue"],
    ["originalDescription", "initialDescription", "", "stringValue"],
    ["isCurrentPosition", "isCurrentPosition", true, "booleanValue"],
    ["endCurrentPositionIds", "endCurrentPositionIds", [], "stringListValue"],
    ["location", "location", LOCATION, "stringValue"],
    ["geoLocationId", "geoLocationId", -1, "intValue"],
    ["locationType", "locationType", LOCATION_TYPE, "stringValue"],
    ["headline", "headline", headline, "stringValue"],
    // false + explicit text = LinkedIn uses exactly the headline we send.
    [
      "shouldDynamicallyCreateHeadline",
      "dynamicallyCreateHeadline",
      false,
      "booleanValue",
    ],
    ["jobSource", "jobSource", "", "stringValue"],
    ["showSourceOfHire", "displaySourceOfHire", false, "booleanValue"],
    ["skills", "ReorderableSkillsFormBindingsskillIdsBinding", [], "stringListValue"],
    [
      "uploadedMedia",
      null,
      { $type: "proto.sdui.media.MediaList", mediaFiles: [] },
      "mediaListValue",
      "position-mediaList",
    ],
    ["uploadedMediaAssetUrns", null, [], "stringListValue", "position-mediaAssetUrns"],
    // WEV = work-email verification; this position is not email verified.
    ["isWevValidated", "isWevValidated", false, "booleanValue"],
    [
      "progressIndicator",
      null,
      true,
      "booleanValue",
      "isActiveProfileFormLoadingProfileEditForm",
    ],
  ];

  return { fields, prefix: P };
}

export function buildPositionRequestBody({
  profileId,
  vanityName,
  companyName,
  orgId,
  headline,
  start,
}) {
  const { fields, prefix } = buildFields({ companyName, orgId, headline, start });
  const keyOf = (field) => (field[1] === null ? field[4] : prefix + field[1]);

  const states = fields.map((field) => ({
    key: keyOf(field),
    namespace: MEM,
    value: field[2],
    originalProtoCase: field[3],
    protoKey: {
      $type: "proto.sdui.Key",
      value: { $case: "id", id: keyOf(field) },
    },
  }));

  const requestedStateKeys = [
    ...fields
      .filter((field) => field[0] !== "progressIndicator")
      .map((field) => ({ key: { value: { $case: "id", id: keyOf(field) } } })),
    { key: { value: { $case: "id", id: `${prefix}aiSuggestionTrackingId` } } },
    {
      key: {
        value: { $case: "id", id: "isActiveProfileFormLoadingProfileEditForm" },
      },
    },
  ];

  const payload = { profileId };
  fields.forEach((field) => {
    payload[field[0]] = { key: keyOf(field), namespace: MEM };
  });
  payload.aiSuggestionTrackingId = {
    key: `${prefix}aiSuggestionTrackingId`,
    namespace: MEM,
  };
  payload.hasChanges = {
    key: "isActiveProfileFormHasChangesProfileEditForm",
    namespace: MEM,
  };
  Object.assign(payload, {
    hasExistingProfileSkills: true,
    vanityName,
    mediaItems: [],
    positionFormEntryPoint: "Detail",
  });

  const reqArgs = {
    $type: "proto.sdui.actions.requests.RequestedArguments",
    requestedStateKeys,
    payload,
    requestMetadata: { $type: "proto.sdui.common.RequestMetadata" },
  };

  return {
    requestId: "com.linkedin.sdui.requests.profile.saveProfilePositionForm",
    serverRequest: {
      requestId: "com.linkedin.sdui.requests.profile.saveProfilePositionForm",
      requestedArguments: reqArgs,
      onClientRequestFailureAction: { actions: [] },
      isApfcEnabled: false,
      isStreaming: false,
      rumPageKey: "",
    },
    states, // copy 1
    requestedArguments: {
      ...reqArgs,
      states, // copy 2 — must match copy 1
      screenId:
        "com.linkedin.sdui.flagshipnav.profile.ProfilePositionDetailsAddForm",
      knownTemplateIds: [],
    },
  };
}

/**
 * The GoLogin SDK rejects with a WebSocket ErrorEvent rather than an Error, and
 * that object holds a circular reference to the underlying ClientRequest. Turn
 * anything non-Error into a real Error carrying just the useful message.
 */
function toError(value, fallbackMessage) {
  if (value instanceof Error) {
    return value;
  }

  const message =
    (value && typeof value === "object" && typeof value.message === "string"
      ? value.message
      : typeof value === "string"
        ? value
        : null) || fallbackMessage;

  return new Error(message);
}

function longestCommonPrefix(values) {
  if (!values.length) {
    return "";
  }

  let prefix = values[0];

  values.slice(1).forEach((value) => {
    let index = 0;

    while (index < prefix.length && index < value.length && prefix[index] === value[index]) {
      index += 1;
    }

    prefix = prefix.slice(0, index);
  });

  return prefix;
}

// Modern LinkedIn member ids are a fixed-width obfuscated string.
const MEMBER_ID_LENGTH = 39;

/**
 * Pulls the signed-in member's id and vanity name out of the /in/me/ HTML.
 *
 * Two traps live here. The id is embedded as `...profile.card.ref<ID><Suffix>`
 * with suffixes like "Topcard" and "SupportedLocales", so a greedy match grabs
 * the suffix too — taking the common prefix of the distinct matches strips it.
 * And /in/me/ answers 200 without redirecting, so the response URL says "me"
 * rather than the real vanity; that has to come from the profile links instead.
 */
export function parseSelfProfile(html, responseUrl = "") {
  const source = String(html || "");

  const fsdMatches = [
    ...new Set(
      [...source.matchAll(/urn:li:fsd_profile:([A-Za-z0-9_-]+)/g)].map((match) => match[1]),
    ),
  ];
  const rawMatches = [
    ...new Set([...source.matchAll(/ACoAA[A-Za-z0-9_-]+/g)].map((match) => match[0])),
  ];

  let profileId = fsdMatches[0] || null;

  if (!profileId && rawMatches.length) {
    const prefix = longestCommonPrefix(rawMatches);
    profileId = prefix.length >= MEMBER_ID_LENGTH ? prefix : rawMatches[0];
  }

  if (profileId && profileId.length > MEMBER_ID_LENGTH && profileId.startsWith("ACoAA")) {
    profileId = profileId.slice(0, MEMBER_ID_LENGTH);
  }

  const vanityCounts = new Map();
  [...source.matchAll(/linkedin\.com\/in\/([A-Za-z0-9\-_%]+)/g)].forEach((match) => {
    const slug = match[1];

    if (!slug || slug.toLowerCase() === "me") {
      return;
    }

    vanityCounts.set(slug, (vanityCounts.get(slug) || 0) + 1);
  });

  let vanityName =
    [...vanityCounts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] || null;

  if (!vanityName) {
    const fromUrl = (String(responseUrl).match(/\/in\/([A-Za-z0-9\-_%]+)/) || [])[1];
    vanityName = fromUrl && fromUrl.toLowerCase() !== "me" ? fromUrl : null;
  }

  return { profileId, vanityName, idCandidates: rawMatches.slice(0, 4) };
}

const EXPERIENCE_PATH = "/details/experience/";

export function extractPositionIdsFromExperienceHtml(html) {
  return [
    ...new Set(
      [...String(html || "").matchAll(/details\/experience\/edit\/forms\/(\d+)/g)].map(
        (match) => match[1],
      ),
    ),
  ];
}

/**
 * Every position on the experience page exposes its id through the edit-form
 * link (/details/experience/edit/forms/<positionId>/). Snapshotting these
 * before and after the write is what lets us identify the row we created
 * without guessing from titles.
 */
async function readPositionIds(page, vanityName) {
  const html = await page.evaluate(async (path) => {
    const response = await fetch(path, { credentials: "include" });
    return response.text();
  }, `/in/${vanityName}${EXPERIENCE_PATH}`);

  return extractPositionIdsFromExperienceHtml(html);
}

function withTimeout(promise, timeoutMs, message) {
  let timer = null;

  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

async function releaseCloudProfile(token, profileId) {
  await fetch(`https://api.gologin.com/browser/${profileId}/web`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});
}

/**
 * Opens the GoLogin profile, verifies the LinkedIn session is alive, and adds the
 * fixed current position at the given company.
 *
 * Pass submit:false to run everything except the write, which is the safe way to
 * confirm a profile is usable without touching the live LinkedIn account.
 */
export async function addCurrentPosition({
  goLoginProfileId,
  companyId,
  companyName,
  submit = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onProgress = null,
}) {
  const token = requireEnv("GOLOGIN_API_KEY");
  const orgId = Number(companyId);

  if (!goLoginProfileId) {
    throw new Error("A GoLogin profile is required to prepare the LinkedIn profile");
  }

  if (!Number.isFinite(orgId) || orgId <= 0) {
    throw new Error(`Company URN "${companyId}" is not a numeric LinkedIn company id`);
  }

  if (!companyName) {
    throw new Error("A company name is required to add the position");
  }

  const start = positionStartDate();

  async function report(event, detail = {}) {
    if (typeof onProgress === "function") {
      await onProgress({ event, ...detail });
    }
  }

  await report("launching_browser", { goLoginProfileId });

  const gl = GologinApi({ token });
  let browser;

  try {
    ({ browser } = await withTimeout(
      gl.launch({ profileId: goLoginProfileId, cloud: true }),
      timeoutMs,
      "Timed out launching the GoLogin cloud browser",
    ));
  } catch (error) {
    const reason = await describeGoLoginLaunchFailure(error, {
      token,
      profileId: goLoginProfileId,
    });
    await releaseCloudProfile(token, goLoginProfileId);
    throw new Error(
      `Could not launch the GoLogin cloud browser for this profile: ${reason}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  }

  try {
    const page = await browser.newPage();
    await withTimeout(
      page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded" }),
      timeoutMs,
      "Timed out opening LinkedIn in the GoLogin profile",
    );

    if (/\/login|\/checkpoint|\/authwall|\/uas\//.test(page.url())) {
      throw new Error(
        `The LinkedIn session in this GoLogin profile is not logged in (${page.url()}). Log in manually in that profile first.`,
      );
    }

    await report("session_verified", { url: page.url() });

    const raw = await page.evaluate(async () => {
      const response = await fetch("/in/me/", { credentials: "include" });

      return { html: await response.text(), responseUrl: response.url };
    });
    const me = parseSelfProfile(raw.html, raw.responseUrl);

    if (!me.profileId || !me.vanityName) {
      throw new Error(
        `Could not resolve the LinkedIn profile for this GoLogin profile (id=${
          me.profileId || "none"
        }, vanity=${me.vanityName || "none"})`,
      );
    }

    if (me.profileId.length !== MEMBER_ID_LENGTH) {
      throw new Error(
        `Resolved an unexpected LinkedIn member id "${me.profileId}" (${me.profileId.length} chars); refusing to write a position with it`,
      );
    }

    await report("profile_resolved", {
      vanityName: me.vanityName,
      linkedinProfileId: me.profileId,
    });

    const body = buildPositionRequestBody({
      profileId: me.profileId,
      vanityName: me.vanityName,
      companyName,
      orgId,
      headline: POSITION_HEADLINE,
      start,
    });

    if (!submit) {
      return {
        submitted: false,
        vanityName: me.vanityName,
        linkedinProfileId: me.profileId,
        companyName,
        orgId,
        title: POSITION_TITLE,
        headline: POSITION_HEADLINE,
        start,
      };
    }

    await report("submitting_position", {
      title: POSITION_TITLE,
      companyName,
      orgId,
      start,
    });

    const idsBefore = await readPositionIds(page, me.vanityName).catch(() => null);

    const result = await withTimeout(
      page.evaluate(async (requestBody) => {
        const csrf = (document.cookie.match(/JSESSIONID="?([^";]+)"?/) || [])[1];
        const response = await fetch(
          "/flagship-web/rsc-action/actions/server-request?sduiid=com.linkedin.sdui.requests.profile.saveProfilePositionForm",
          {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "csrf-token": csrf,
              "x-li-rsc-stream": "true",
              "x-li-anchor-page-key": "d_flagship3_profile_self_add_position",
            },
            body: JSON.stringify(requestBody),
          },
        );

        return { status: response.status, text: (await response.text()).slice(0, 800) };
      }, body),
      timeoutMs,
      "Timed out submitting the LinkedIn position",
    );

    if (result.status < 200 || result.status >= 300) {
      throw new Error(
        `LinkedIn rejected the position write with HTTP ${result.status}: ${String(
          result.text || "",
        ).slice(0, 200)}`,
      );
    }

    // Identify the row we just created by diffing the ids. If this is not
    // unambiguous we return null rather than a guess — the cleanup step refuses
    // to delete a position it cannot prove it created.
    const idsAfter = await readPositionIds(page, me.vanityName).catch(() => null);
    let positionId = null;
    let positionIdSource = "unavailable";

    if (Array.isArray(idsBefore) && Array.isArray(idsAfter)) {
      const added = idsAfter.filter((id) => !idsBefore.includes(id));

      if (added.length === 1) {
        positionId = added[0];
        positionIdSource = "diff";
      } else {
        positionIdSource = added.length ? "ambiguous" : "not_found";
      }
    }

    const positionIndex =
      positionId && Array.isArray(idsAfter) ? idsAfter.indexOf(positionId) : -1;
    const isPrimaryPosition =
      positionIndex === 0 ? true : positionIndex > 0 ? false : null;

    return {
      submitted: true,
      vanityName: me.vanityName,
      linkedinProfileId: me.profileId,
      companyName,
      orgId,
      title: POSITION_TITLE,
      headline: POSITION_HEADLINE,
      start,
      positionId,
      positionIdSource,
      positionIndex: positionIndex >= 0 ? positionIndex : null,
      isPrimaryPosition,
      positionIdsBefore: idsBefore,
      positionIdsAfter: idsAfter,
      responseStatus: result.status,
      responsePreview: String(result.text || "").slice(0, 4000),
    };
  } catch (error) {
    throw toError(error, "The GoLogin profile could not be prepared");
  } finally {
    // gl.exit() runs stopLocal(), which fails for cloud runs; close the CDP
    // connection and release the cloud profile through the REST API instead.
    await browser.close().catch(() => {});
    await releaseCloudProfile(token, goLoginProfileId);
  }
}

/* ---------------------------------------------------------------- delete --
 * Reverting the profile once a job has fully succeeded.
 *
 * The delete request mirrors the add, with three differences taken from a
 * captured browser request: it carries a positionId, endDate is zeroed, and a
 * few fields flip (isWevValidated true, hasExistingProfileSkills false, and
 * allowProfileEditBroadcasts / companyRequired swap proto cases).
 * ------------------------------------------------------------------------ */

const DELETE_REQUEST_ID = "com.linkedin.sdui.requests.profile.deleteProfilePositionForm";
const ZERO_DATE = { $type: "proto.sdui.common.Date", day: 0, month: 0, year: 0 };

export function buildDeletePositionRequestBody({
  profileId,
  positionId,
  vanityName,
  companyName,
  orgId,
  headline,
  start,
}) {
  const P = `auto-binding-${randomUUID()}ProfilePositionForm`;

  // [payloadFieldName, stateKeySuffix (null = literal key), value, protoCase, literalKey]
  const fields = [
    ["allowProfileEditBroadcasts", "allowProfileEditBroadcasts", false, "booleanValue"],
    ["title", "title", POSITION_TITLE, "stringValue"],
    ["employmentType", "employmentType", EMPLOYMENT, "stringValue"],
    ["isCompanyRequired", "companyRequired", false, "expression"],
    [
      "organizationEntityId",
      "organizationEntityId",
      { type: "bigint", value: String(orgId) },
      "signedLongValue",
    ],
    ["organizationId", "organizationId", orgId, "intValue"],
    ["companyName", "companyName", companyName, "stringValue"],
    [
      "startDate",
      "startDate",
      { $type: "proto.sdui.common.Date", ...start },
      "dateValue",
    ],
    ["endDate", "endDate", ZERO_DATE, "dateValue"],
    ["description", "description", "", "stringValue"],
    ["originalDescription", "initialDescription", "", "stringValue"],
    ["isCurrentPosition", "isCurrentPosition", true, "booleanValue"],
    ["endCurrentPositionIds", "endCurrentPositionIds", [], "stringListValue"],
    ["location", "location", LOCATION, "stringValue"],
    ["geoLocationId", "geoLocationId", -1, "intValue"],
    ["locationType", "locationType", LOCATION_TYPE, "stringValue"],
    ["headline", "headline", headline, "stringValue"],
    [
      "shouldDynamicallyCreateHeadline",
      "dynamicallyCreateHeadline",
      false,
      "booleanValue",
    ],
    ["jobSource", "jobSource", "", "stringValue"],
    ["showSourceOfHire", "displaySourceOfHire", false, "booleanValue"],
    ["skills", "ReorderableSkillsFormBindingsskillIdsBinding", [], "expression"],
    [
      "uploadedMedia",
      null,
      { $type: "proto.sdui.media.MediaList", mediaFiles: [] },
      "mediaListValue",
      "position-mediaList",
    ],
    ["uploadedMediaAssetUrns", null, [], "stringListValue", "position-mediaAssetUrns"],
    ["isWevValidated", "isWevValidated", true, "booleanValue"],
    [
      "progressIndicator",
      null,
      true,
      "booleanValue",
      "isActiveProfileFormLoadingProfileEditForm",
    ],
  ];

  const keyOf = (field) => (field[1] === null ? field[4] : P + field[1]);

  const states = fields.map((field) => ({
    key: keyOf(field),
    namespace: MEM,
    value: field[2],
    originalProtoCase: field[3],
    protoKey: {
      $type: "proto.sdui.Key",
      value: { $case: "id", id: keyOf(field) },
    },
  }));

  const requestedStateKeys = [
    ...fields
      .filter((field) => field[0] !== "progressIndicator")
      .map((field) => ({ key: { value: { $case: "id", id: keyOf(field) } } })),
    { key: { value: { $case: "id", id: `${P}aiSuggestionTrackingId` } } },
    {
      key: {
        value: { $case: "id", id: "isActiveProfileFormLoadingProfileEditForm" },
      },
    },
  ];

  const payload = { profileId, positionId: String(positionId) };
  fields.forEach((field) => {
    payload[field[0]] = { key: keyOf(field), namespace: MEM };
  });
  payload.aiSuggestionTrackingId = {
    key: `${P}aiSuggestionTrackingId`,
    namespace: MEM,
  };
  payload.hasChanges = {
    key: "isActiveProfileFormHasChangesProfileEditForm",
    namespace: MEM,
  };
  Object.assign(payload, {
    hasExistingProfileSkills: false,
    vanityName,
    mediaItems: [],
  });

  const reqArgs = {
    $type: "proto.sdui.actions.requests.RequestedArguments",
    requestedStateKeys,
    payload,
    requestMetadata: { $type: "proto.sdui.common.RequestMetadata" },
  };

  return {
    requestId: DELETE_REQUEST_ID,
    serverRequest: {
      requestId: DELETE_REQUEST_ID,
      requestedArguments: reqArgs,
      onClientRequestFailureAction: { actions: [] },
      isApfcEnabled: false,
      isStreaming: false,
      rumPageKey: "",
    },
    states,
    requestedArguments: {
      ...reqArgs,
      states,
      screenId: "",
      knownTemplateIds: [],
    },
  };
}

/**
 * Removes the position this pipeline added, restoring the profile.
 *
 * Refuses to run without a positionId that the add step proved it created, so
 * a failed lookup leaves the profile untouched rather than deleting a real
 * position belonging to the account holder.
 */
export async function deleteAddedPosition({
  goLoginProfileId,
  positionId,
  companyId,
  companyName,
  start,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onProgress = null,
}) {
  const token = requireEnv("GOLOGIN_API_KEY");
  const orgId = Number(companyId);

  if (!goLoginProfileId) {
    throw new Error("A GoLogin profile is required to remove the position");
  }

  if (!String(positionId || "").trim()) {
    throw new Error(
      "No position id was recorded for this job, so the position cannot be removed safely",
    );
  }

  async function report(event, detail = {}) {
    if (typeof onProgress === "function") {
      await onProgress({ event, ...detail });
    }
  }

  await report("launching_browser", { goLoginProfileId });

  const gl = GologinApi({ token });
  let browser;

  try {
    ({ browser } = await withTimeout(
      gl.launch({ profileId: goLoginProfileId, cloud: true }),
      timeoutMs,
      "Timed out launching the GoLogin cloud browser",
    ));
  } catch (error) {
    const reason = await describeGoLoginLaunchFailure(error, {
      token,
      profileId: goLoginProfileId,
    });
    await releaseCloudProfile(token, goLoginProfileId);
    throw new Error(
      `Could not launch the GoLogin cloud browser for this profile: ${reason}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  }

  try {
    const page = await browser.newPage();
    await withTimeout(
      page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded" }),
      timeoutMs,
      "Timed out opening LinkedIn in the GoLogin profile",
    );

    if (/\/login|\/checkpoint|\/authwall|\/uas\//.test(page.url())) {
      throw new Error(
        `The LinkedIn session in this GoLogin profile is not logged in (${page.url()}).`,
      );
    }

    const raw = await page.evaluate(async () => {
      const response = await fetch("/in/me/", { credentials: "include" });

      return { html: await response.text(), responseUrl: response.url };
    });
    const me = parseSelfProfile(raw.html, raw.responseUrl);

    if (!me.profileId || !me.vanityName) {
      throw new Error("Could not resolve the LinkedIn profile for this GoLogin profile");
    }

    // The position must still be present, and must be one we know about.
    const idsBefore = await readPositionIds(page, me.vanityName);

    if (!idsBefore.includes(String(positionId))) {
      return {
        deleted: false,
        skipped: true,
        reason: "already_absent",
        positionId: String(positionId),
        vanityName: me.vanityName,
      };
    }

    const body = buildDeletePositionRequestBody({
      profileId: me.profileId,
      positionId,
      vanityName: me.vanityName,
      companyName,
      orgId,
      headline: POSITION_HEADLINE,
      start: start || positionStartDate(),
    });

    await report("submitting_delete", { positionId: String(positionId) });

    const result = await withTimeout(
      page.evaluate(
        async ({ requestBody, vanity, positionRef }) => {
          const csrf = (document.cookie.match(/JSESSIONID="?([^";]+)"?/) || [])[1];
          const response = await fetch(
            "/flagship-web/rsc-action/actions/server-request?sduiid=com.linkedin.sdui.requests.profile.deleteProfilePositionForm",
            {
              method: "POST",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "csrf-token": csrf,
                "x-li-rsc-stream": "true",
                "x-li-anchor-page-key": "d_flagship3_profile_self_edit_position",
                referer: `https://www.linkedin.com/in/${vanity}/details/experience/edit/forms/${positionRef}/`,
              },
              body: JSON.stringify(requestBody),
            },
          );

          return { status: response.status, text: (await response.text()).slice(0, 2000) };
        },
        { requestBody: body, vanity: me.vanityName, positionRef: String(positionId) },
      ),
      timeoutMs,
      "Timed out submitting the LinkedIn position delete",
    );

    if (result.status < 200 || result.status >= 300) {
      throw new Error(
        `LinkedIn rejected the position delete with HTTP ${result.status}: ${String(
          result.text || "",
        ).slice(0, 200)}`,
      );
    }

    // Confirm it actually went, rather than trusting a 200.
    const idsAfter = await readPositionIds(page, me.vanityName).catch(() => null);
    const stillPresent = Array.isArray(idsAfter)
      ? idsAfter.includes(String(positionId))
      : null;

    if (stillPresent === true) {
      throw new Error(
        `LinkedIn returned ${result.status} but position ${positionId} is still on the profile`,
      );
    }

    return {
      deleted: true,
      skipped: false,
      positionId: String(positionId),
      vanityName: me.vanityName,
      linkedinProfileId: me.profileId,
      responseStatus: result.status,
      verified: stillPresent === false,
      responsePreview: String(result.text || "").slice(0, 400),
    };
  } catch (error) {
    throw toError(error, "The position could not be removed");
  } finally {
    await browser.close().catch(() => {});
    await releaseCloudProfile(token, goLoginProfileId);
  }
}
