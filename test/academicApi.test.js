import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandler as createAdminHandler } from "../netlify/functions/admin-portfolio-data.js";
import { createHandler as createPublicHandler } from "../netlify/functions/portfolio-data.js";
import { createAdminSessionService } from "../src/admin/adminSessionService.js";
import { PortfolioService } from "../src/services/portfolioService.js";
import { RedisPortfolioStore } from "../src/storage/redisPortfolioStore.js";
import { normalizePortfolioData, validateCompletePortfolioPayload } from "../src/validation/portfolioData.js";
import { readFile } from "node:fs/promises";
import { DEFAULT_PORTFOLIO_DATA_PATH } from "../src/storage/jsonPortfolioStore.js";

const origin = "http://localhost:3000";

async function setup(initial = { jobs: [{ title: "Research Intern", company: "Example lab" }], projects: [{ name: "Report on Reflectometry" }] }) {
  let stored = structuredClone(initial);
  const writes = [];
  const portfolioService = new PortfolioService({
    store: new RedisPortfolioStore({
      key: "portfolio:test",
      redis: {
        get: async () => structuredClone(stored),
        set: async (key, data) => {
          writes.push({ key, data: structuredClone(data) });
          stored = structuredClone(data);
        }
      }
    })
  });
  const sessionService = createAdminSessionService({ getSessionSecret: () => "academic-contract-test-signing-secret" });
  const session = await sessionService.createSession({ email: "admin@example.org" });
  const admin = createAdminHandler({ portfolioService, sessionService });
  const publicHandler = createPublicHandler({ portfolioService });
  const event = (method, body, csrf = session.csrfToken) => ({
    httpMethod: method,
    headers: { origin, cookie: session.cookie, ...(csrf === undefined ? {} : { "x-csrf-token": csrf }) },
    body: body === undefined ? "" : JSON.stringify(body)
  });
  return { admin, publicHandler, event, writes, getStored: () => stored };
}

test("legacy GETs compute stable IDs/defaults without writing Redis or requiring public auth", async () => {
  const { admin, publicHandler, event, writes } = await setup();
  const first = await publicHandler({ httpMethod: "GET", headers: {} });
  const second = await admin(event("GET"));
  const third = await publicHandler({ httpMethod: "GET", headers: {} });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["Access-Control-Allow-Origin"], "*");
  assert.equal(first.headers["Set-Cookie"], undefined);
  assert.equal(second.headers["Access-Control-Allow-Origin"], origin);
  assert.equal(second.headers["Access-Control-Allow-Credentials"], "true");
  assert.deepEqual(JSON.parse(first.body), JSON.parse(second.body));
  assert.equal(first.body, third.body);
  assert.equal(JSON.parse(first.body).profile.email, "");
  assert.equal(writes.length, 0);
});

test("academic PUT persists metadata and IDs, then public GET returns the saved payload", async () => {
  const { admin, publicHandler, event, writes, getStored } = await setup();
  const initial = JSON.parse((await admin(event("GET"))).body);
  const roleId = initial.jobs[0].id;
  const projectId = initial.projects[0].id;
  initial.profile = { name: "", headline: "", summary: "", location: "", email: "public@example.org", cvUrl: "", portraitUrl: "https://example.org/approved-portrait.jpg", researchInterests: [] };
  initial.research = {};
  initial.jobs[0].title = "Renamed role";
  Object.assign(initial.projects[0], {
    name: "Renamed report", status: "in-preparation", outputType: "manuscript",
    contribution: "Analysis", relatedRoleIds: [roleId], collaborators: ["Example Author"],
    imageUrls: ["/a.png", "", "/b.png"],
    imageDescriptions: ["A", "Discard", "B"], imageBackupDescriptions: ["Backup A", "Discard", "Backup B"],
    links: ["https://example.org/report.pdf"], linksDescriptions: ["Working manuscript"], linksBackupDescriptions: ["Report link"]
  });
  const response = await admin(event("PUT", initial));
  const saved = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["Access-Control-Allow-Origin"], origin);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].key, "portfolio:test");
  assert.deepEqual(getStored(), saved);
  assert.equal(saved.jobs[0].id, roleId);
  assert.equal(saved.jobs[0].category, "research");
  assert.equal(saved.projects[0].id, projectId);
  assert.equal(saved.projects[0].status, "in-preparation");
  assert.deepEqual(saved.projects[0].relatedRoleIds, [roleId]);
  assert.deepEqual(saved.projects[0].imageDescriptions, ["A", "B"]);
  assert.deepEqual(saved.projects[0].imageBackupDescriptions, ["Backup A", "Backup B"]);
  assert.equal(saved.profile.name, "");
  assert.equal(saved.profile.portraitUrl, "https://example.org/approved-portrait.jpg");
  assert.equal(saved.research.thesisSummary, "");
  const publicResponse = await publicHandler({ httpMethod: "GET", headers: {} });
  assert.deepEqual(JSON.parse(publicResponse.body), saved);
  assert.equal(publicResponse.headers["Set-Cookie"], undefined);
});

test("submitted project status survives authenticated PUT and both GET endpoints", async () => {
  const { admin, publicHandler, event, getStored, writes } = await setup({
    projects: [
      { id: "journal-manuscript", name: "Journal manuscript", category: "research",
        outputType: "manuscript", status: "in-preparation",
        authors: ["Example Author"], links: ["https://example.org/preprint"] },
      { id: "other-paper", name: "Other paper", category: "research",
        outputType: "preprint", status: "preprint" }
    ]
  });
  const expected = JSON.parse((await admin(event("GET"))).body);
  expected.projects[0].status = "submitted";
  assert.equal(validateCompletePortfolioPayload(expected).valid, true);

  const response = await admin(event("PUT", expected));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), expected);
  assert.deepEqual(getStored(), expected);
  assert.deepEqual(JSON.parse((await admin(event("GET"))).body), expected);
  assert.deepEqual(JSON.parse((await publicHandler({ httpMethod: "GET" })).body), expected);
  assert.equal(writes.length, 1);
});

test("clearing current residence persists without changing historical locations or other content", async () => {
  const { admin, publicHandler, event, getStored } = await setup();
  const initial = JSON.parse((await admin(event("GET"))).body);
  initial.profile.location = "Example current residence";
  initial.profile.availability = "Available for PhD opportunities";
  initial.jobs[0].location = "Historical work location";
  initial.jobs[0].mapLocation = "Historical work map context";
  initial.jobs[0].imageUrls = ["/historical.gif"];
  initial.jobs[0].imageDescriptions = ["Historical image"];
  initial.jobs[0].imageBackupDescriptions = ["Historical alternative"];
  initial.education = [{ institution: "Historical university", location: "Historical study location", mapLocation: "Historical campus context" }];
  initial.research.thesisInstitution = "Explicit research institution";
  const first = await admin(event("PUT", initial));
  assert.equal(first.statusCode, 200);
  const before = JSON.parse(first.body);
  const expected = structuredClone(before);
  expected.profile.location = "";

  const cleared = await admin(event("PUT", expected));
  assert.equal(cleared.statusCode, 200);
  assert.deepEqual(JSON.parse(cleared.body), expected);
  assert.deepEqual(getStored(), expected);
  const publicResponse = await publicHandler({ httpMethod: "GET", headers: {} });
  assert.deepEqual(JSON.parse(publicResponse.body), expected);
  assert.equal(publicResponse.headers["Set-Cookie"], undefined);

  const legacy = structuredClone(expected);
  delete legacy.profile;
  const repeated = await admin(event("PUT", legacy));
  assert.equal(repeated.statusCode, 200);
  assert.deepEqual(JSON.parse(repeated.body), expected);
  assert.equal(normalizePortfolioData(getStored()).profile.location, "");
});

test("legacy saves preserve existing profile/research while explicit empties clear them", async () => {
  const { admin, event } = await setup();
  const body = JSON.parse((await admin(event("GET"))).body);
  body.profile.email = "public@example.org";
  body.research.thesisTitle = "Explicit working title";
  assert.equal((await admin(event("PUT", body))).statusCode, 200);
  delete body.profile;
  delete body.research;
  const legacySaved = JSON.parse((await admin(event("PUT", body))).body);
  assert.equal(legacySaved.profile.email, "public@example.org");
  assert.equal(legacySaved.research.thesisTitle, "Explicit working title");
  const cleared = JSON.parse((await admin(event("PUT", { ...legacySaved, profile: {}, research: {} }))).body);
  assert.equal(cleared.profile.email, "");
  assert.equal(cleared.research.thesisTitle, "");
});

test("supervisor survives authenticated PUT/public GET and omitted-field legacy saves; explicit empty clears", async () => {
  const { admin, publicHandler, event, getStored, writes } = await setup();
  const body = JSON.parse((await admin(event("GET"))).body);
  Object.assign(body.research, { thesisSupervisor: "Van-Dinh Nguyen", thesisInstitution: "Trinity College Dublin", thesisStart: "2026-09-25", thesisEnd: "2027-04-19" });
  const saved = await admin(event("PUT", body));
  assert.equal(saved.statusCode, 200);
  assert.equal(getStored().research.thesisSupervisor, "Van-Dinh Nguyen");
  const publicResponse = await publicHandler({ httpMethod: "GET", headers: {} });
  assert.equal(publicResponse.headers["Access-Control-Allow-Origin"], "*");
  assert.equal(publicResponse.headers["Set-Cookie"], undefined);
  assert.equal(JSON.parse(publicResponse.body).research.thesisSupervisor, "Van-Dinh Nguyen");
  delete body.research.thesisSupervisor;
  body.research.thesisSummary = "Updated aim, not an established result.";
  const legacy = JSON.parse((await admin(event("PUT", body))).body);
  assert.equal(legacy.research.thesisSupervisor, "Van-Dinh Nguyen");
  assert.equal(legacy.research.thesisSummary, body.research.thesisSummary);
  assert.equal((await admin(event("PUT", { ...body, research: { ...body.research, thesisSupervisor: 4 } }))).statusCode, 400);
  const denied = event("PUT", body); delete denied.headers.cookie;
  assert.equal((await admin(denied)).statusCode, 401);
  assert.equal((await admin(event("PUT", body, "bad-csrf"))).statusCode, 403);
  assert.equal(writes.length, 2);
  const cleared = JSON.parse((await admin(event("PUT", { ...body, research: { ...body.research, thesisSupervisor: "" } }))).body);
  assert.equal(cleared.research.thesisSupervisor, "");
});

test("a complete frontend payload with unspecified project fields survives PUT and public GET", async () => {
  const { admin, publicHandler, event, getStored } = await setup();
  const legacy = JSON.parse(await readFile(DEFAULT_PORTFOLIO_DATA_PATH, "utf8"));
  const body = normalizePortfolioData(legacy);
  body.projects = body.projects.map((project) => ({ ...project, outputType: "", status: "" }));
  body.research.thesisStatus = "";
  assert.equal(validateCompletePortfolioPayload(body).valid, true);
  const response = await admin(event("PUT", body));
  assert.equal(response.statusCode, 200);
  const saved = JSON.parse(response.body);
  assert.deepEqual(saved, body);
  assert.deepEqual(getStored(), body);
  const publicResponse = await publicHandler({ httpMethod: "GET", headers: {} });
  assert.deepEqual(JSON.parse(publicResponse.body), body);
  assert.ok(saved.projects.every((project) => project.outputType === "" && project.status === ""));
  assert.equal(saved.research.thesisStatus, "");
});

test("invalid academic writes return 400 with CORS and never reach Redis", async () => {
  const { admin, event, writes } = await setup();
  const body = JSON.parse((await admin(event("GET"))).body);
  for (const changed of [
    { profile: { cvUrl: "javascript:alert(1)" } },
    { profile: { portraitUrl: "javascript:alert(1)" } },
    { projects: [{ status: "v1.0.0" }] },
    { jobs: [{ category: "unknown" }] },
    { projects: [{ relatedRoleIds: ["missing-role"] }] }
  ]) {
    const response = await admin(event("PUT", { ...body, ...changed }));
    assert.equal(response.statusCode, 400);
    assert.equal(response.headers["Access-Control-Allow-Origin"], origin);
    assert.equal(response.headers["Access-Control-Allow-Credentials"], "true");
  }
  assert.equal(writes.length, 0);
});

test("academic writes still enforce cookie authentication, CSRF and allowed methods", async () => {
  const { admin, event, writes } = await setup();
  const body = JSON.parse((await admin(event("GET"))).body);
  const unauthenticated = event("PUT", body);
  delete unauthenticated.headers.cookie;
  assert.equal((await admin(unauthenticated)).statusCode, 401);
  const missingCsrf = event("PUT", body);
  delete missingCsrf.headers["x-csrf-token"];
  assert.equal((await admin(missingCsrf)).statusCode, 403);
  assert.equal((await admin(event("PUT", body, "bad-token"))).statusCode, 403);
  assert.equal((await admin(event("PATCH", body))).statusCode, 405);
  assert.equal(writes.length, 0);
});

test("legacy admin saves retain omitted authors by ID, explicit clears work and ID-less omissions fail safely", async () => {
  const { admin, publicHandler, event, writes } = await setup();
  const initial = JSON.parse((await admin(event("GET"))).body);
  initial.projects[0].authors = ["First Author", "Second Author"];
  initial.projects[0].collaborators = ["Separate Collaborator"];
  initial.projects[0].skills = ["React.js", "React", "An arbitrary new skill"];
  assert.equal((await admin(event("PUT", initial))).statusCode, 200);
  const legacy = structuredClone(initial);
  delete legacy.projects[0].authors;
  legacy.projects[0].name = "Renamed by old editor";
  const preserved = JSON.parse((await admin(event("PUT", legacy))).body);
  assert.deepEqual(preserved.projects[0].authors, ["First Author", "Second Author"]);
  assert.deepEqual(preserved.projects[0].collaborators, ["Separate Collaborator"]);
  assert.deepEqual(preserved.projects[0].skills, ["React", "An arbitrary new skill"]);
  assert.equal(Object.hasOwn(legacy.projects[0], "authors"), false);
  const unsupported = structuredClone(legacy);
  delete unsupported.projects[0].id;
  const count = writes.length;
  const rejected = await admin(event("PUT", unsupported));
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.headers["Access-Control-Allow-Origin"], origin);
  assert.equal(writes.length, count);
  const publicData = JSON.parse((await publicHandler({ httpMethod: "GET", headers: {} })).body);
  assert.deepEqual(publicData.projects[0].authors, ["First Author", "Second Author"]);
  preserved.projects[0].authors = [];
  const cleared = JSON.parse((await admin(event("PUT", preserved))).body);
  assert.deepEqual(cleared.projects[0].authors, []);
});

test("author profiles round-trip in byline order with ordered, trimmed links and intact project metadata", async () => {
  const { admin, publicHandler, event, getStored } = await setup();
  const body = JSON.parse((await admin(event("GET"))).body);
  const project = body.projects[0];
  assert.equal(Object.hasOwn(project, "authorProfiles"), false);
  project.authors = ["First Author", " Second Author ", "Third Author"];
  project.collaborators = ["Separate Collaborator"];
  project.links = ["/paper.pdf"];
  project.authorProfiles = [
    { name: "Second Author ", links: [{ label: " ORCID ", url: " https://orcid.example.org/id " }] },
    { name: "First Author", links: [
      { label: "Personal site", url: "https://first.example.org/" },
      { label: "University", url: "http://university.example.org/first" }
    ] },
    { name: "Third Author", links: [] }
  ];

  const put = await admin(event("PUT", body));
  assert.equal(put.statusCode, 200);
  const saved = JSON.parse(put.body);
  assert.deepEqual(saved.projects[0].authorProfiles, [
    project.authorProfiles[1],
    { name: "Second Author", links: [{ label: "ORCID", url: "https://orcid.example.org/id" }] }
  ]);
  for (const field of ["id", "authors", "collaborators", "links"]) {
    assert.deepEqual(saved.projects[0][field], project[field]);
  }
  assert.deepEqual(saved, getStored());
  assert.deepEqual(JSON.parse((await admin(event("GET"))).body), saved);
  assert.deepEqual(JSON.parse((await publicHandler({ httpMethod: "GET" })).body), saved);
});

test("legacy saves retain author links by project ID and byline edits retain only matching profiles", async () => {
  const profiles = [
    { name: "First Author", links: [{ label: "Site", url: "https://first.example.org/" }] },
    { name: "Second Author", links: [{ label: "Site", url: "https://second.example.org/" }] }
  ];
  const { admin, event, writes } = await setup({
    projects: [{ id: "paper-one", name: "Paper", authors: ["First Author", "Second Author"], authorProfiles: profiles }]
  });
  const legacy = JSON.parse((await admin(event("GET"))).body);
  delete legacy.projects[0].authorProfiles;
  delete legacy.projects[0].authors;
  legacy.projects[0].name = "Renamed paper";
  const put = await admin(event("PUT", legacy));
  assert.equal(put.statusCode, 200);
  assert.deepEqual(JSON.parse(put.body).projects[0], {
    ...legacy.projects[0], authors: ["First Author", "Second Author"], authorProfiles: profiles
  });

  legacy.projects[0].authors = ["New Author", "Second Author"];
  legacy.projects.push({ id: "paper-two", name: "New paper", authors: ["First Author"], collections: [] });
  const edited = await admin(event("PUT", legacy));
  assert.equal(edited.statusCode, 200);
  assert.deepEqual(JSON.parse(edited.body).projects[0].authorProfiles, [profiles[1]]);
  assert.equal(Object.hasOwn(JSON.parse(edited.body).projects[1], "authorProfiles"), false);

  const idless = structuredClone(legacy);
  delete idless.projects[0].id;
  const rejected = await admin(event("PUT", idless));
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.body, /stable project IDs/);
  assert.equal(writes.length, 2);

  legacy.projects[0].authorProfiles = [];
  const cleared = await admin(event("PUT", legacy));
  assert.equal(cleared.statusCode, 200);
  assert.equal(Object.hasOwn(JSON.parse(cleared.body).projects[0], "authorProfiles"), false);
  assert.deepEqual(JSON.parse(cleared.body).projects[0].authors, legacy.projects[0].authors);
});

test("invalid author profiles fail before storage, including when matched against an inherited byline", async () => {
  const { admin, event, writes } = await setup({
    projects: [{ id: "paper-one", name: "Paper", authors: ["Explicit Author"], collaborators: ["Separate Collaborator"] }]
  });
  const body = JSON.parse((await admin(event("GET"))).body);
  const link = { label: "Site", url: "https://example.org/" };
  const profile = { name: "Explicit Author", links: [link] };
  for (const [authorProfiles, expectedError] of [
    [null, /authorProfiles must be an array/],
    [[{}], /name must be a non-empty string/],
    [[{ ...profile, name: "explicit author" }], /name must match/],
    [[{ ...profile, name: "Separate Collaborator" }], /name must match/],
    [[profile, { ...profile, name: " Explicit Author " }], /name must be unique/],
    [[{ ...profile, links: {} }], /links must be an array/],
    [[{ ...profile, links: [{ ...link, label: " " }] }], /label must be a non-empty string/],
    ...["", "javascript:alert(1)", "data:text/html,test", "//example.org", "/profile", "https:///example.org",
      "https://name:password@example.org", "https://exa\nmple.org", "https://example.org\\path"]
      .map((url) => [[{ ...profile, links: [{ ...link, url }] }], /url must be an absolute HTTP/])
  ]) {
    body.projects[0].authorProfiles = authorProfiles;
    const response = await admin(event("PUT", body));
    assert.equal(response.statusCode, 400);
    assert.match(response.body, expectedError);
  }

  delete body.projects[0].authors;
  body.projects[0].authorProfiles = [{ ...profile, name: "Separate Collaborator" }];
  const unmatched = await admin(event("PUT", body));
  assert.equal(unmatched.statusCode, 400);
  assert.match(unmatched.body, /name must match/);
  assert.equal(writes.length, 0);

  body.projects[0].authorProfiles = [profile];
  const valid = await admin(event("PUT", body));
  assert.equal(valid.statusCode, 200);
  assert.deepEqual(JSON.parse(valid.body).projects[0].authors, ["Explicit Author"]);
  assert.deepEqual(JSON.parse(valid.body).projects[0].authorProfiles, [profile]);
});

test("GET filters malformed stored profile data while preserving the byline and leaving storage untouched", async () => {
  const initial = { projects: [{
    name: "Paper",
    authors: ["First Author", "Second Author"],
    authorProfiles: [
      null,
      { name: "Uncredited Author", links: [{ label: "Site", url: "https://example.org/" }] },
      { name: "First Author", links: [
        { label: "Unsafe", url: "javascript:alert(1)" },
        { label: "Homepage", url: "https://first.example.org/", privateField: "omit" }
      ] },
      { name: "First Author", links: [{ label: "University", url: "https://university.example.org/first" }] },
      { name: "Second Author", links: [{ label: "", url: "https://second.example.org/" }] }
    ]
  }] };
  const { admin, publicHandler, event, getStored, writes } = await setup(initial);
  const response = await publicHandler({ httpMethod: "GET" });
  const project = JSON.parse(response.body).projects[0];
  assert.deepEqual(project.authors, initial.projects[0].authors);
  assert.deepEqual(project.authorProfiles, [{ name: "First Author", links: [
    { label: "Homepage", url: "https://first.example.org/" },
    { label: "University", url: "https://university.example.org/first" }
  ] }]);
  assert.deepEqual(JSON.parse((await admin(event("GET"))).body), JSON.parse(response.body));
  assert.deepEqual(getStored(), initial);
  assert.equal(writes.length, 0);
});

const researchPerson = {
  name: "Example Researcher", role: "Supervisor", context: "Signal analysis",
  links: [
    { label: "University profile", url: "https://university.example.org/researcher" },
    { label: "Personal page", url: "http://researcher.example.org/" }
  ]
};

test("people credits round-trip on jobs, projects and the thesis alongside legacy metadata", async () => {
  const { admin, publicHandler, event, getStored } = await setup({
    jobs: [{ id: "lab-role", title: "Research placement", company: "Lab", start: "2024" },
      { id: "other-role", title: "Other placement", company: "Lab", start: "2023" }],
    projects: [{
      id: "report", name: "Research report", authors: ["Report Author"], collaborators: ["Report Contributor"],
      authorProfiles: [{ name: "Report Author", links: [{ label: "Website", url: "https://example.org/author" }] }]
    }],
    research: { thesisSupervisor: "Legacy Thesis Supervisor" }
  });
  const original = JSON.parse((await admin(event("GET"))).body);
  const expected = structuredClone(original);
  expected.jobs[0].people = [
    researchPerson,
    { ...researchPerson, context: "Instrument commissioning", links: [] }
  ];
  expected.projects[0].people = [{ ...researchPerson, role: "Direct collaborator", context: "" }];
  expected.research.thesisPeople = [{ ...researchPerson, name: "Legacy Thesis Supervisor", context: "Thesis" }];
  const request = structuredClone(expected);
  Object.assign(request.jobs[0].people[0], {
    name: " Example Researcher ", role: " Supervisor ", context: " Signal analysis ", privateNote: "omit"
  });
  request.jobs[0].people[0].links[0] = {
    label: " University profile ", url: " https://university.example.org/researcher ", privateId: "omit"
  };

  const saved = await admin(event("PUT", request));
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(JSON.parse(saved.body), expected);
  assert.deepEqual(getStored(), expected);
  assert.deepEqual(JSON.parse((await admin(event("GET"))).body), expected);
  assert.deepEqual(JSON.parse((await publicHandler({ httpMethod: "GET" })).body), expected);
});

test("legacy saves preserve people by stable ID and on the thesis, while explicit empty arrays clear", async () => {
  const { admin, event, writes } = await setup({
    jobs: [{ id: "lab-role", title: "Placement", people: [researchPerson] }],
    projects: [{ id: "report", name: "Report", people: [researchPerson] }],
    research: { thesisSupervisor: "Example Researcher", thesisPeople: [researchPerson] }
  });
  const original = JSON.parse((await admin(event("GET"))).body);
  const legacy = structuredClone(original);
  delete legacy.jobs[0].people;
  delete legacy.projects[0].people;
  delete legacy.research.thesisPeople;
  delete legacy.research.thesisSupervisor;
  legacy.jobs[0].title = "Renamed role";
  legacy.projects[0].name = "Renamed report";
  legacy.research.thesisTitle = "Renamed thesis";
  const expected = structuredClone(original);
  expected.jobs[0].title = legacy.jobs[0].title;
  expected.projects[0].name = legacy.projects[0].name;
  expected.research.thesisTitle = legacy.research.thesisTitle;

  const retained = await admin(event("PUT", legacy));
  assert.equal(retained.statusCode, 200);
  assert.deepEqual(JSON.parse(retained.body), expected);
  const noResearch = structuredClone(legacy);
  delete noResearch.research;
  const retainedResearch = await admin(event("PUT", noResearch));
  assert.equal(retainedResearch.statusCode, 200);
  assert.deepEqual(JSON.parse(retainedResearch.body), expected);

  for (const section of ["jobs", "projects"]) {
    const idless = structuredClone(legacy);
    delete idless[section][0].id;
    const rejected = await admin(event("PUT", idless));
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.body, /people credits require stable IDs/);
  }
  assert.equal(writes.length, 2);

  legacy.jobs[0].people = [];
  legacy.projects[0].people = [];
  legacy.research.thesisPeople = [];
  const cleared = await admin(event("PUT", legacy));
  assert.equal(cleared.statusCode, 200);
  delete expected.jobs[0].people;
  delete expected.projects[0].people;
  delete expected.research.thesisPeople;
  assert.deepEqual(JSON.parse(cleared.body), expected);
});

test("invalid people credits produce field-specific errors and never write", async () => {
  const { admin, event, writes } = await setup();
  const original = JSON.parse((await admin(event("GET"))).body);
  const job = original.jobs[0];
  const project = original.projects[0];
  const research = original.research;
  const invalidRequests = [
    [{ jobs: [{ ...job, people: null }] }, "jobs[0].people must be an array"],
    [{ projects: [{ ...project, people: [{ ...researchPerson, name: "" }] }] }, "projects[0].people[0].name"],
    [{ research: { ...research, thesisPeople: [{ ...researchPerson, role: 1 }] } }, "research.thesisPeople[0].role"],
    [{ jobs: [{ ...job, people: [{ ...researchPerson, context: null }] }] }, "jobs[0].people[0].context"],
    [{ projects: [{ ...project, people: [{ ...researchPerson, links: null }] }] }, "projects[0].people[0].links"],
    [{ projects: [{ ...project, people: [{ ...researchPerson, links: [{ label: "", url: "https://example.org" }] }] }] },
      "projects[0].people[0].links[0].label"],
    ...["javascript:alert(1)", "/profile", "//example.org", "https://name:pass@example.org"].map(url => [
      { research: { ...research, thesisPeople: [{ ...researchPerson, links: [{ label: "Page", url }] }] } },
      "research.thesisPeople[0].links[0].url"
    ])
  ];
  for (const [changes, error] of invalidRequests) {
    const response = await admin(event("PUT", { ...original, ...changes }));
    assert.equal(response.statusCode, 400);
    assert.ok(JSON.parse(response.body).details.some(detail => detail.startsWith(error)));
  }
  assert.equal(writes.length, 0);
});

test("GET drops incomplete people credits and unsafe links without writing", async () => {
  const { publicHandler, writes } = await setup({
    jobs: [{ title: "Placement", people: [null, { ...researchPerson, name: "" }, {
      ...researchPerson, context: null, links: [{ label: "Unsafe", url: "data:text/plain,test" }]
    }] }],
    projects: [{ name: "Report", people: [] }],
    research: { thesisSupervisor: "Plain text supervisor" }
  });
  const body = JSON.parse((await publicHandler({ httpMethod: "GET" })).body);
  assert.deepEqual(body.jobs[0].people, [{ ...researchPerson, context: "", links: [] }]);
  assert.equal(Object.hasOwn(body.projects[0], "people"), false);
  assert.equal(Object.hasOwn(body.research, "thesisPeople"), false);
  assert.equal(body.research.thesisSupervisor, "Plain text supervisor");
  assert.equal(writes.length, 0);
});
