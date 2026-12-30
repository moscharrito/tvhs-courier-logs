/* Who may call what.
 *
 * Ticket 4.2. Every endpoint the application mounts, called by every kind of
 * caller, with the answer written down. The table below is the access control
 * matrix: it is the specification, and the test is the proof.
 *
 * Two rules make it work.
 *
 * ONE: authorization is asserted, never anything else. An allowed caller must
 * not be answered 401 or 403; a denied caller must be answered 401 or 403. The
 * ids are deliberately nonexistent and the bodies deliberately empty, so an
 * allowed caller usually gets 400 or 404 and that counts as a pass. What is
 * being tested is the gate, not the handler behind it.
 *
 * TWO, which falls out of one: a route must decide who may call it BEFORE it
 * decides whether the thing exists. A handler that answers 404 to a caller who
 * should have been refused has told them the id is free, and told the auditor
 * nothing. This test found exactly that in the manual event endpoint.
 *
 * The coverage guard at the bottom compares this table against the routes the
 * application actually mounts. A new endpoint fails the suite until somebody
 * writes down who is allowed to call it, which is the point.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';

const UH = '/api/projects/uh/uh';
/* Driver applications hang off the project, not off the uh module: they are
   a platform concern that every future contract will want. */
const UH_PROJECT = '/api/projects/uh';
const PASS = 'matrix-pass-31';

let srv;
/** principal -> supertest agent, plus `anon` for no session at all. */
const who = {};
/** principal -> the credentials to open a second session with. */
const CREDENTIALS = {};

/* Every caller the application can have. The names are used in the table.
 *
 * Three project roles since ticket 5.12, so three project principals plus the
 * two that hold no uh membership. `dispatcher` and `manager` used to be here
 * as separate people; they are administrators now. */
/* `applicant` is the DoorDash model's cost, pinned. Since ticket 6.1 signup
   creates a real account with a real password for somebody nobody has vetted,
   and the property that makes that safe is that it belongs to no project. It
   is in this table so that every row below is also the question "can an
   unvetted stranger reach this", answered for the whole application at once. */
/* `finance` is a billing partner and the newest principal, from 8 December
   2026. It is in this list before it is in any row below, which is the whole
   point of adding it here first: `denied` at the bottom of this file is every
   principal a row does NOT name, so the moment this name exists every route
   in the application is asserted to refuse it, and the handful that should
   not refuse it have to be written down. */
const PRINCIPALS = ['anon', 'applicant', 'outsider', 'pharmacy', 'lead', 'courier', 'finance', 'projectAdmin', 'platformAdmin'];

/* Shorthand for the groups the table uses over and over. `platformAdmin` is a
 * member of every project at boot, so it appears in every project group. */
const EVERYONE = PRINCIPALS;
const SIGNED_IN = ['applicant', 'outsider', 'pharmacy', 'lead', 'courier', 'finance', 'projectAdmin', 'platformAdmin'];
const PLATFORM_ADMIN = ['platformAdmin'];
/* NOT `finance`, deliberately, and this is the list where that is easiest to
   get wrong. What UH_MEMBER covers is the furniture of belonging to the
   project -- notifications, the switches for them, the message thread on an
   order, "which driver am I". A billing partner belongs to the project in
   the sense that they hold a membership row and in no other: they have no
   run, no counter and no order to discuss, and a notification feed is a live
   view of the operation arriving uninvited. Their whole grant is the
   invoices router. */
const UH_MEMBER = ['pharmacy', 'lead', 'courier', 'projectAdmin', 'platformAdmin'];
/* UH_MANAGE used to be narrower than UH_STAFF: editing the rate card and
 * issuing an invoice were an ops manager's, and a dispatcher was refused
 * them. The merge in 5.12 made those the same set of people, so there is one
 * name for it now rather than two identical lists pretending otherwise. */
const UH_STAFF = ['projectAdmin', 'platformAdmin'];
/* WHOEVER IS ACTUALLY CARRYING A LOAD, which is no longer only a courier.
 *
 * A site manager covers a route when a driver does not turn up -- "collect
 * package from any site where drivers fail to show up unannounced, and run
 * as cover to the drivers if possible" (Izy Business, 26 October 2026) --
 * and the same person verifies everybody else's proof of delivery and
 * counts the drivers daily, which is `lead`. A membership carries one role
 * per project, so the alternative was a second login for the same human,
 * and a proof of delivery signed by an identity that is not theirs.
 *
 * It grants no new SIGHT: a lead already reads every order, address and
 * proof of delivery on the board. See the note on operate in
 * modules/uh/stop.ts. `pharmacy` is still nowhere near any of these. */
const UH_OPERATES = ['lead', 'courier', 'projectAdmin', 'platformAdmin'];
/* A site lead reads their own pharmacies' work and nothing else. The guard
 * only says who may knock; what they actually see is narrowed by
 * modules/uh/lead-scope.ts, which has its own tests. */
const UH_LEAD_READ = ['lead', 'courier', 'projectAdmin', 'platformAdmin'];
/* The board is the lead's screen: today's packages at their counter and the
 * drivers on shift there. A courier has their own run and does not get it. */
const UH_LEAD_BOARD = ['lead', 'projectAdmin', 'platformAdmin'];
/* Moving an order between drivers, which is the lead's one write. Not
 * creating a run, resequencing one or closing it. */
const UH_REASSIGN = ['lead', 'projectAdmin', 'platformAdmin'];
/* ONE SITE MANAGER, from ticket 7.20. The eight per-counter leads are gone;
   `lead` is now a single person who dispatches the whole contract, handles
   what comes back and talks to drivers on site. They see the operation and
   not the commercials, which is the line these rows draw. */
const UH_DISPATCH = ['lead', 'projectAdmin', 'platformAdmin'];
const UH_DISPATCH_AND_COURIER = ['lead', 'courier', 'projectAdmin', 'platformAdmin'];
const UH_MANAGE = UH_STAFF;
/* READING AN INVOICE WE HAVE ALREADY SENT, which since 8 December 2026 is a
   role of its own rather than a borrowed admin account. `finance` is
   accounts payable on either side of the contract; the whole of what it may
   do is in this one group and in no other list in this file. WRITING stays
   UH_MANAGE: issue, void, mark paid, delete and adjust are not in here, and
   a draft is not readable through these rows either -- modules/uh/invoices.ts
   answers 404 on one, which is tested in uh-finance-portal.test.mjs because
   this file asserts who may knock rather than what they are shown. */
const UH_BILLING_READ = ['finance', 'projectAdmin', 'platformAdmin'];
const UH_CLIENT_VIEW = ['pharmacy', 'projectAdmin', 'platformAdmin'];
/* THE SORT BENCH. Dispatch, the counter staff who physically put the
   packages into piles, and -- since 24 November 2026 -- the drivers, who
   now pull their own parcels out of the heap themselves.

   A COURIER WAS DELIBERATELY NOT HERE, and the reason is worth keeping
   where the next person to widen this list will read it: "they already
   have their own round on their phone, and this route would let them ask
   about somebody else's patients."

   The second half is still true, and admitting the role did not answer
   it -- a scope did. modules/uh/sort.ts pins a courier to their own runs,
   so another driver's package comes back as no match at all. THIS ROW
   CANNOT SEE THAT. It proves the door is open, not that the room is
   partitioned; uh-sort.test.mjs covers the partition, and that pair is
   the whole guarantee. Do not read a green row here as "couriers may
   sort anything". */
const UH_SORT = ['pharmacy', 'lead', 'courier', 'projectAdmin', 'platformAdmin'];
/* THE PROOF-OF-DELIVERY EXPORT, which used to share the constant above
   because the two happened to allow the same four roles.

   THEY ARE NOT THE SAME RULE AND THE SHARING WAS A TRAP. Admitting couriers
   to the sort bench silently admitted them to a zip of every delivery and
   every proof, patient data and all -- one word, in a file whose whole job
   is to make that impossible. This test caught it, which is the argument
   for the file; splitting the constant is the argument for not relying on
   it twice. Two rules that agree today are still two rules. */
const UH_CLIENT_EXPORT = ['pharmacy', 'lead', 'projectAdmin', 'platformAdmin'];
/* The daily list: a pharmacy sends its own, and DISPATCH SENDS ANYBODY'S.
   `lead` is the contract's dispatcher since 7.20 and the lists mostly arrive
   by email for them to upload, so the one screen that starts the day cannot
   be the one thing they are locked out of. Which counters they may upload
   FOR is the scope on their membership, pinned in uh-client-import.test.mjs,
   not something this table can express. */
const UH_LIST_UPLOAD = ['pharmacy', 'lead', 'projectAdmin', 'platformAdmin'];
/* Taking a list off a board, and the saved column mapping behind it. Not a
   pharmacy: a counter that sent the wrong file rings dispatch rather than
   having a list vanish from under whoever is part way through planning it. */
const UH_LIST_REPAIR = ['lead', 'projectAdmin', 'platformAdmin'];
const TVHS_MEMBER = ['outsider', 'platformAdmin'];
/* Three TVHS endpoints are for drivers and nobody else, checked by platform
 * role inside the handler. The platform administrator is refused them too. */
const TVHS_DRIVER = ['outsider'];

beforeAll(async () => {
    srv = await startServer();
    const admin = await srv.login('admin');

    /* One account per project role, plus a signed-in caller with no uh
       membership at all. That last one is the cross-project check: it holds a
       valid session for this application and must still be refused every uh
       endpoint. */
    const people = [
        ['matrix.pharmacy', 'pharmacy'],
        ['matrix.lead', 'lead'],
        ['matrix.courier', 'courier'],
        ['matrix.finance', 'finance'],
        ['matrix.projectadmin', 'admin'],
    ];
    for (const [username, role] of people) {
        const created = await admin.post('/api/users').send({ username, name: username, password: PASS, role: 'staff' });
        expect(created.status, created.text).toBe(201);
        const member = await admin.put(`/api/users/${username}/memberships/uh`).send({ role, settings: {} });
        expect(member.status, member.text).toBe(200);
    }
    /* The outsider is the seeded TVHS driver: a real account, a valid session,
       and no membership of uh at all. Every uh row below is therefore also a
       cross-project check. */

    const signIn = async (username) => {
        const a = srv.agent();
        const res = await a.post('/api/login').send({ username, password: PASS });
        expect(res.status, `${username}: ${res.text}`).toBe(200);
        return a;
    };
    Object.assign(CREDENTIALS, {
        outsider: { username: srv.creds.south.username, password: srv.creds.south.password },
        pharmacy: { username: 'matrix.pharmacy', password: PASS },
        lead: { username: 'matrix.lead', password: PASS },
        courier: { username: 'matrix.courier', password: PASS },
        finance: { username: 'matrix.finance', password: PASS },
        projectAdmin: { username: 'matrix.projectadmin', password: PASS },
        platformAdmin: { username: srv.creds.admin.username, password: srv.creds.admin.password },
    });
    /* An applicant: signs up through the public form, so they hold a real
       credential and no membership anywhere. */
    const applicantEmail = 'matrix.applicant@example.com';
    const applied = await srv.agent().post('/api/driver-applications').send({
        projectCode: 'uh', name: 'Matrix Applicant', email: applicantEmail,
        phone: '210-555-0400', password: PASS,
    });
    expect(applied.status, applied.text).toBe(202);
    Object.assign(CREDENTIALS, { applicant: { username: applicantEmail, password: PASS } });

    who.anon = srv.agent();
    who.applicant = await signIn(applicantEmail);
    who.outsider = await srv.login('south');
    who.pharmacy = await signIn('matrix.pharmacy');
    who.lead = await signIn('matrix.lead');
    who.courier = await signIn('matrix.courier');
    who.finance = await signIn('matrix.finance');
    who.projectAdmin = await signIn('matrix.projectadmin');
    who.platformAdmin = admin;
});
afterAll(async () => { await srv.stop(); });

/* Two kinds of row need care.
 *
 * SIGN_IN: the endpoint's whole job is to judge credentials, so a 401 from it
 * means "those are wrong", not "you may not ask". The assertion for these is
 * that the caller reached the handler: never 403, and never the framework's
 * own "Not authenticated".
 *
 * LOGOUT: calling it would end the session of the agent that called it and
 * quietly turn every later row into a 401. It is called on a throwaway
 * session instead.
 */
const SIGN_IN = 'sign-in';
const LOGOUT = 'logout';

/* ------------------------------------------------------------- the matrix */

/* [method, path, allowed principals, note]
 *
 * Ids are nonexistent on purpose (see the header). Bodies are empty on
 * purpose. Anything that is not 401 or 403 counts as allowed. */
const MATRIX = [
    /* --- sign-in and public surface. Open by necessity: a person who cannot
       sign in yet has no session to be judged by. Each one is here so that
       "public" is a recorded decision rather than a missing gate. */
    ['POST', '/api/login', EVERYONE, 'sign in', SIGN_IN],
    ['POST', '/api/login/pin', EVERYONE, 'PIN sign-in, throttled', SIGN_IN],
    ['POST', '/api/login/pin/setup', EVERYONE, 'password required in the body', SIGN_IN],
    ['GET', '/api/login/device', EVERYONE, 'is this phone enrolled', SIGN_IN],
    ['POST', '/api/login/device', EVERYONE, 'PIN sign-in from an enrolled phone, throttled', SIGN_IN],
    ['POST', '/api/devices/enrol', EVERYONE, 'password required in the body', SIGN_IN],
    /* PUBLIC BY NECESSITY AND BY DESIGN. Somebody who cannot sign in cannot
       be asked to sign in first. Both are throttled on the caller and the
       request route is throttled on the address asked about as well, and
       both answer identically whether or not an account exists -- the
       property that stops this being a staff directory. See
       core/auth/password-reset.ts and server/test/password-reset.test.mjs,
       which is where that behaviour is actually proved; this row records
       only that being open was a decision. */
    ['POST', '/api/password-reset/request', EVERYONE, 'ask for a reset code by email', SIGN_IN],
    ['POST', '/api/password-reset/confirm', EVERYONE, 'use a code to set a new password', SIGN_IN],
    ['GET', '/api/session', EVERYONE, 'who am I, or nobody', SIGN_IN],
    ['POST', '/api/logout', EVERYONE, 'ending a session needs no permission', LOGOUT],
    ['GET', '/api/drivers/list', EVERYONE, 'names and whether a PIN is set, for the picker'],
    ['GET', '/api/login/projects', EVERYONE, 'project names only'],
    ['GET', '/api/config', EVERYONE, 'timezone and date'],
    ['GET', '/health', EVERYONE, 'liveness'],
    /* Public on purpose and required to stay that way: both app stores need a
       privacy policy a reviewer can open without an account, and it has to
       remain reachable for as long as the app is listed. It serves a document
       from the repository and reads nothing from the database. */
    ['GET', '/privacy', EVERYONE, 'the privacy policy, which must not need a session'],

    /* --- a caller acting on themselves */
    ['GET', '/api/me/projects', SIGNED_IN, 'my memberships'],
    ['GET', '/api/me/sessions', SIGNED_IN, 'my live devices'],
    /* Shows the addresses that carried the caller's own request, which is how
       the trusted hop count is diagnosed rather than guessed. Administrators
       only: it is our infrastructure's shape as much as anybody's address. */
    ['GET', '/api/me/forwarding', PLATFORM_ADMIN, 'what the proxies in front of us said'],
    /* Signed in is the whole requirement, and the current password is the
       real guard: see core/users/routes.ts. Anything narrower would put a
       client's password rotation back through an Izy administrator, which is
       the gap this closed. */
    ['POST', '/api/me/password', SIGNED_IN, 'changing my own password, current one required'],
    /* The one thing an unvetted account may read, and only ever their own:
       the query is keyed on the session's username, so there is no id to
       change. Anybody without an application gets a 404. */
    ['GET', '/api/me/application', SIGNED_IN, 'my own application status'],
    ['PUT', '/api/me/application/checks/nope', SIGNED_IN, 'what I can supply about myself, which verifies nothing'],
    ['DELETE', '/api/me/sessions/others', SIGNED_IN, 'sign out everywhere else'],
    ['DELETE', '/api/me/sessions/nope', SIGNED_IN, 'sign out one of mine'],
    ['GET', '/api/devices', SIGNED_IN, 'my enrolled phones'],
    ['DELETE', '/api/devices/999999', SIGNED_IN, 'owner or admin, checked in the handler'],

    /* --- the platform administrator. A project role of admin is not this:
       matrix.projectadmin runs the uh contract and still cannot read the user
       directory or the audit log. */
    ['GET', '/api/users', PLATFORM_ADMIN, 'the directory'],
    ['POST', '/api/users', PLATFORM_ADMIN, 'create a person'],
    ['GET', '/api/users/nobody', PLATFORM_ADMIN, 'one person'],
    ['PATCH', '/api/users/nobody', PLATFORM_ADMIN, 'change a person'],
    ['POST', '/api/users/nobody/password', PLATFORM_ADMIN, 'reset a password'],
    ['PUT', '/api/users/nobody/pin', PLATFORM_ADMIN, 'set a PIN'],
    ['DELETE', '/api/users/nobody/pin', PLATFORM_ADMIN, 'clear a PIN'],
    ['PUT', '/api/users/nobody/memberships/uh', PLATFORM_ADMIN, 'grant a project role'],
    ['DELETE', '/api/users/nobody/memberships/uh', PLATFORM_ADMIN, 'remove one'],
    ['GET', '/api/users/nobody/sessions', PLATFORM_ADMIN, 'somebody else s devices'],
    ['DELETE', '/api/users/nobody/sessions', PLATFORM_ADMIN, 'revoke them all'],
    ['DELETE', '/api/users/nobody/sessions/nope', PLATFORM_ADMIN, 'revoke one'],
    ['GET', '/api/users/nobody/devices', PLATFORM_ADMIN, 'somebody else s phones'],
    ['GET', '/api/audit', PLATFORM_ADMIN, 'the audit log'],
    /* Who is about to be emailed and what about. Platform admin for the same
       reason as the audit log: it is a list of named staff and their
       addresses, and reading it is a thing somebody may have to account for.
       See core/notify/queue.ts. */
    ['GET', '/api/mail-queue', PLATFORM_ADMIN, 'what is waiting to go out by email'],
    /* Deciding somebody will not be told what they were going to be told.
       Platform admin, like reading the queue: a narrower role could close a
       notification about a delivery they would rather nobody heard about. */
    ['POST', '/api/mail-queue/close', PLATFORM_ADMIN, 'close a notification without sending it'],

    /* --- driver applications (tickets 6.1 and 6.2).
     *
     * The public one is EVERYONE on purpose and is the only write in this
     * whole table a stranger may make. It can create an application and
     * nothing else: no user, no session, no membership. The rest of the
     * flow, including the approval that does create an account, is staff. */
    ['POST', '/api/driver-applications', EVERYONE, 'apply to drive: public, and creates nothing that can sign in'],
    /* SES bounce and complaint notifications. Public by necessity: SNS posts
       from the internet carrying no credential of ours, so there is no
       session to check and no role to require.
       THE GATE IS NOT HERE. Every message is refused unless Amazon's
       signature verifies, the certificate came from an AWS SNS host over
       https, and the topic is ours. See core/notify/sns.ts. Reaching this
       route proves nothing; a stranger gets a 403 from the verifier. */
    ['POST', '/api/webhooks/ses', EVERYONE, 'SNS carries no session: the gate is signature verification, not a role'],
    /* Twilio delivery receipts and patient replies. Public for exactly the
       reason the SES row above is: a carrier posts from the internet with
       no credential of ours, so there is no session to check and no role
       to require.
       THE GATE IS NOT HERE EITHER, and on these two it is load bearing in a
       way worth spelling out. The status route writes the delivery evidence
       a dispute turns on; the inbound route writes an OPT-OUT, so one forged
       STOP would silence texting to any number a stranger chose and the
       silence would read as the patient's own decision. Every request is
       refused unless an HMAC-SHA1 over the CONFIGURED url -- never
       req.host, which is a header -- verifies against the Twilio auth
       token. A server with no PUBLIC_BASE_URL refuses both outright rather
       than accept what it cannot check. See core/notify/twilio-webhooks.ts
       and twilio-signature.ts. */
    ['POST', '/api/webhooks/twilio/status', EVERYONE,
        'Twilio carries no session: the gate is signature verification, not a role'],
    ['POST', '/api/webhooks/twilio/inbound', EVERYONE,
        'a patient reply carries no session: the gate is signature verification, not a role'],
    ['GET', `${UH_PROJECT}/driver-applications`, UH_STAFF, 'the application queue'],
    /* Named before '/:id' in this list for the same reason it is mounted
       before it: the report is not an application and must not be reachable
       as one. */
    ['GET', `${UH_PROJECT}/driver-applications/standing`, UH_STAFF, 'who is about to lapse: names every courier and their paperwork'],
    ['GET', `${UH_PROJECT}/driver-applications/999999`, UH_STAFF, 'one application'],
    ['PUT', `${UH_PROJECT}/driver-applications/999999/checks/nope`, UH_STAFF, 'record an onboarding check'],
    ['POST', `${UH_PROJECT}/driver-applications/999999/approve`, UH_STAFF, 'approve: the only door to an account'],
    ['POST', `${UH_PROJECT}/driver-applications/999999/reject`, UH_STAFF, 'reject, with a reason'],

    /* --- retention (ticket 4.6). A platform-wide policy, and a purge that
       deletes patient records, so the same gate as the audit log. */
    ['GET', '/api/retention', PLATFORM_ADMIN, 'the policy and what is flagged'],
    ['POST', '/api/retention/sweep', PLATFORM_ADMIN, 'count now'],
    ['POST', '/api/retention/purge', PLATFORM_ADMIN, 'remove a category, by approved count'],

    /* --- a project, and the TVHS module inside it. The uh principals are not
       members of tvhs, so every row below is also a cross-project check. */
    ['GET', '/api/projects/tvhs', TVHS_MEMBER, 'one project, members only'],
    ['GET', '/api/projects/tvhs/tvhs/routes', TVHS_MEMBER, ''],
    ['POST', '/api/projects/tvhs/tvhs/checkin', TVHS_DRIVER, 'drivers clock in; nobody else, not even an admin'],
    ['GET', '/api/projects/tvhs/tvhs/checkin', TVHS_MEMBER, ''],
    ['GET', '/api/projects/tvhs/tvhs/checkins/history', TVHS_MEMBER, ''],
    ['GET', '/api/projects/tvhs/tvhs/logs', TVHS_MEMBER, ''],
    ['POST', '/api/projects/tvhs/tvhs/logs', TVHS_DRIVER, 'a driver files their own log'],
    ['DELETE', '/api/projects/tvhs/tvhs/logs', TVHS_DRIVER, 'and corrects it'],
    ['GET', '/api/projects/tvhs/tvhs/logs/export', TVHS_MEMBER, ''],
    ['GET', '/api/projects/tvhs/tvhs/admin/checkins', PLATFORM_ADMIN, 'platform admin, not a tvhs role'],
    ['GET', '/api/projects/tvhs/tvhs/admin/checkins/history', PLATFORM_ADMIN, ''],
    ['GET', '/api/projects/tvhs/tvhs/admin/logs', PLATFORM_ADMIN, ''],
    ['GET', '/api/projects/tvhs/tvhs/admin/stats', PLATFORM_ADMIN, ''],
    ['GET', '/api/projects/tvhs/tvhs/admin/drivers', PLATFORM_ADMIN, ''],
    ['GET', '/api/projects/tvhs/tvhs/admin/export', PLATFORM_ADMIN, ''],

    /* --- project settings: business hours, SLA windows, the operating
       parameters of the contract. Read by the people who run it. A client
       viewer has no business knowing what our internal goal is. */
    ['GET', '/api/projects/uh/settings', UH_OPERATES, 'the courier app reads business hours'],
    ['PATCH', '/api/projects/uh/settings', UH_MANAGE, ''],
    /* Renders a candidate patient text without storing it. Management only:
       it reflects back whatever wording is posted, and the people who may
       read the message patients get are the people who may set it. */
    ['GET', '/api/projects/uh/settings/patient-sms', UH_MANAGE, ''],
    ['POST', '/api/projects/uh/settings/patient-sms/preview', UH_MANAGE, ''],

    /* --- the drivers' record. Counts, dates, pharmacies and money; no
       patient is named anywhere in it, which is why a pay record can be
       exported to a bookkeeper. Two shapes rather than one with a flag: a
       courier asks for /me and the username comes off the session, and
       everything that names a driver is dispatch's. */
    ['GET', `${UH}/drivers`, UH_DISPATCH, 'who delivered what; the site manager gets this with the money stripped out'],
    ['GET', `${UH}/drivers/me`, UH_MEMBER, 'a courier reads their own, and only by this route'],
    ['GET', `${UH}/drivers/export.xlsx`, UH_STAFF, 'the payment run as a file'],
    ['GET', `${UH}/drivers/nobody`, UH_DISPATCH, 'naming a driver is dispatch; the site manager gets it without the money'],

    /* --- pharmacies. Addresses and contacts of University Health sites. */
    ['GET', `${UH}/sites`, UH_LEAD_READ, 'a courier needs the pickup address; a lead works at one'],
    ['POST', `${UH}/sites`, UH_MANAGE, ''],
    ['GET', `${UH}/sites/999999`, UH_LEAD_READ, ''],
    ['PATCH', `${UH}/sites/999999`, UH_MANAGE, ''],
    ['DELETE', `${UH}/sites/999999`, UH_MANAGE, ''],

    /* --- address lookup (ticket 1.4). Reading it shows the pharmacies and
       what has been spent; running it spends money and discloses an address
       to a third party, so it takes the role that manages the contract. */
    ['GET', `${UH}/geocode`, UH_STAFF, 'what is located and what it has cost'],
    ['POST', `${UH}/geocode/sites`, UH_MANAGE, 'look up the pharmacies'],
    ['POST', `${UH}/geocode/orders`, UH_MANAGE, 'look up DELIVERY addresses, which are PHI and need the BAA flag'],
    ['POST', `${UH}/geocode/mileage`, UH_MANAGE, 'measure out-of-area miles, which decides what is billed'],

    /* --- the price schedule. What we charge, which is ours and the client
       finance team's, and nobody else's. */
    ['GET', `${UH}/pricing`, UH_STAFF, ''],
    ['GET', `${UH}/pricing/zones`, UH_STAFF, ''],
    ['POST', `${UH}/pricing/quote`, UH_STAFF, ''],

    /* --- the daily list. A whole pharmacy run of patients in one file. */
    /* A pharmacy uploads its own list now, so these four widen from staff to
       the portal's own set. The row says who may CALL them; which pharmacies
       they then reach is the scope, and uh-client-import.test.mjs is where
       that is pinned, because this table cannot express "their own site" with
       an id that deliberately does not exist. */
    ['POST', `${UH}/imports/preview`, UH_LIST_UPLOAD, ''],
    ['POST', `${UH}/imports`, UH_LIST_UPLOAD, ''],
    ['GET', `${UH}/imports`, UH_LIST_UPLOAD, 'reading one discloses what uploading one did'],
    ['GET', `${UH}/imports/export.xlsx`, UH_LIST_UPLOAD, 'which list arrived when, scoped like the list'],
    ['GET', `${UH}/imports/999999`, UH_LIST_UPLOAD, ''],
    /* Scoped exactly like reading one, because it IS reading one: a pharmacy
       may take its own list away as a sheet, and a list belonging to another
       counter answers 404 rather than 403 so ids cannot be walked. */
    ['GET', `${UH}/imports/999999/export.xlsx`, UH_LIST_UPLOAD, 'a pharmacy takes its own list away as a file'],
    /* NOT scoped like reading one, and the narrowing is deliberate. Sending a
       list and reading it back concern a pharmacy's own counter; taking one
       off removes work from a board dispatch now assigns by hand, so a
       counter that sent the wrong file rings dispatch rather than having a
       list vanish from under whoever is part way through planning it. */
    /* AND NARROWER AGAIN FROM 20 DECEMBER 2026. Deleting a list is an
       administrator's act: on 17 and 18 December a dispatch chair on the
       shared admin password deleted seventeen worked lists. A lead takes a
       list OFF instead (the withdraw route, next), which cancels what nobody
       has driven and keeps what somebody has; a list with driven work on it
       is an administrator's even to take off, decided inside the route. */
    ['DELETE', `${UH}/imports/999999`, UH_STAFF, 'deleting a list is an administrator\'s act'],
    ['POST', `${UH}/imports/999999/withdraw`, UH_STAFF, 'taking a list off is an administrator\'s too, from 21 December'],
    ['POST', `${UH}/imports/999999/restore`, UH_STAFF, 'putting a taken-off list back is an administrator\'s'],
    /* --- the drop box (drizzle/0064). A pharmacy hands a file over and
       nothing happens to it: no delivery, no board row, no SLA clock, so
       nothing here is gated by listRelease.allowPortalUpload the way the
       import above is. Which counters each caller reaches is the scope,
       pinned in uh-list-drops.test.mjs. */
    ['POST', `${UH}/list-drops`, UH_LIST_UPLOAD, 'hand a spreadsheet over without importing it'],
    ['GET', `${UH}/list-drops`, UH_LIST_UPLOAD, 'what has been handed over'],
    /* WHAT PATIENTS HAVE TEXTED BACK. Dispatch and an administrator, and
       deliberately NOT a pharmacy -- which is the one row in this file
       where a counter is refused something about its own deliveries.
       A reply is a patient's unprompted free text, addressed to the courier
       who texted them rather than to the counter, and it can contain
       anything they chose to put in it. A site-scoped version would also
       silently drop the replies we cannot place against an order, which are
       the ones most likely to need a person. See the header of
       modules/uh/patient-replies.ts. */
    ['GET', `${UH}/patient-replies`, UH_DISPATCH, 'what patients texted back, and what is still outstanding'],
    ['POST', `${UH}/patient-replies/999999/handled`, UH_DISPATCH, 'mark one dealt with, reversibly'],
    /* THE ONLY WRITE ON THIS SCREEN THAT LEAVES THE BUILDING. Same roles
       as reading them, deliberately: a reply is dispatch's to see and
       dispatch's to answer, and a counter gets neither. */
    ['POST', `${UH}/patient-replies/999999/reply`, UH_DISPATCH, 'send one of the fixed answers'],
    /* The outbound half, dispatch-only for a narrower reason than the
       replies above it. The message is our own template and names no
       pharmacy and no drug, so the BODY is not what decides this; the page
       is a whole day of patient phone numbers, each beside a name and the
       fact that a medical courier is coming. A site-scoped version for
       counters is a reasonable thing to build later and is not this. */
    ['GET', `${UH}/patient-texts`, UH_DISPATCH, 'what we texted patients, and whether it arrived'],
    ['GET', `${UH}/list-drops/999999/file`, UH_LIST_UPLOAD, 'a pharmacy may re-download its own'],
    /* Dispatch's word about our own work: a pharmacy saying "you have dealt
       with this" would be reporting on us rather than on them. */
    ['POST', `${UH}/list-drops/999999/handled`, UH_LIST_REPAIR, 'dispatch, done with it'],

    /* The saved mapping stays ours: reading or clearing it is a repair, and a
       pharmacy gets everything it needs from a preview instead. */
    ['GET', `${UH}/imports/mappings/999999`, UH_LIST_REPAIR, 'the saved mapping is a dispatch repair'],
    ['DELETE', `${UH}/imports/mappings/999999`, UH_LIST_REPAIR, ''],

    /* --- orders: patient names and addresses. */
    /* Taking a STAT by phone is dispatch: a pharmacy ringing to say "this
       one has to go now" is the day's work arriving by another route, and
       queueing it behind an administrator means it is typed late. Which
       counter they may take it FOR is leadMaySee, inside the handler. */
    ['POST', `${UH}/orders`, UH_DISPATCH, 'a manual order'],
    ['GET', `${UH}/orders`, UH_LEAD_READ, 'couriers narrowed to their own work inside, leads to their own pharmacies'],
    /* The same list and the same scoping, because it runs the same filterFor:
       a courier exports their own work and a lead their own pharmacies. */
    ['GET', `${UH}/orders/export.xlsx`, UH_LEAD_READ, 'the list on screen, as a file, scoped the same way'],
    ['GET', `${UH}/orders/summary`, UH_LEAD_READ, ''],
    /* The same list reached with a body, so that a patient's name can be a
       filter without becoming a URL. A POST that reads: scoped identically
       to GET /orders because it runs the same filterFor, and it must be --
       a search route that saw more than the list it mirrors would be a way
       round the courier and pharmacy scoping rather than a convenience. */
    ['POST', `${UH}/orders/search`, UH_LEAD_READ, 'by recipient name, kept out of the query string'],
    ['GET', `${UH}/orders/999999`, UH_LEAD_READ, ''],
    /* Deleting one order, permanently, the same way a whole list goes.
       UH_STAFF and not UH_DISPATCH: a lead may raise an order and read
       their own counter's back, and destroying one is no more theirs to do
       than destroying a list is. */
    /* Dispatch too, from 7 November: the order most in need of removing is
       the one dispatch just mistyped, and making them ring an administrator
       to undo their own typo is how a wrong STAT stays on a board. Scoped by
       loadOr404, which answers 404 for a lead reaching outside their own
       counters. */
    /* ADMIN, at the owner's direction on 18 December 2026. 694fad1 had
       widened this to dispatch on 7 November, when deleting reached only a
       waiting row -- the control was on a pool card and a driven order
       answered 409 for want of a typed reason. Both were fixed the same
       day, so it now destroys a delivered stop, its photographs and its
       invoice line from any screen. Dispatch keeps `unassigned`. */
    ['DELETE', `${UH}/orders/999999`, UH_STAFF, 'any status, including one a driver has worked; no undo'],
    ['POST', `${UH}/orders/999999/out-of-area`, UH_STAFF, 'a courier cannot authorise their own long drive'],
    ['GET', `${UH}/orders/999999/pod.pdf`, UH_LEAD_READ, ''],
    /* Our copy of the signed part 3. Same readers as the document it is a
       page of: a courier may see the sheet they photographed on their own
       run, and a lead their own pharmacy's. */
    ['GET', `${UH}/orders/999999/return-form`, UH_LEAD_READ, ''],
    /* And what the courier saw at the door on a stop that failed. Same
       readers again: it is a page of the same document. */
    ['GET', `${UH}/orders/999999/attempt-photo`, UH_LEAD_READ, ''],
    ['GET', `${UH}/orders/999999/directions`, UH_LEAD_READ, ''],
    ['POST', `${UH}/orders/999999/events`, UH_OPERATES, 'which event is then gated by role again'],
    /* Sending somebody back to a door. Dispatch only: a courier does not
       decide that a delivery is worth a second trip, and a pharmacy asking
       for one is a phone call that a dispatcher then acts on. */
    ['POST', `${UH}/orders/999999/reattempt`, UH_STAFF, ''],
    /* The same thing from the other end, and the reason it is wider.
       `reattempt` is a decision about a trip nobody has made; `redeliver`
       is a report of one that just happened, by the person standing at the
       door. Refusing that does not stop the delivery -- it already
       happened -- it only stops it being recorded, which is the worst of
       the available outcomes. The route checks the order is theirs. */
    ['POST', `${UH}/orders/999999/redeliver`, UH_OPERATES, 'I got back and delivered it'],

    /* --- the door. */
    ['POST', `${UH}/orders/999999/arrive`, UH_OPERATES, ''],
    ['POST', `${UH}/orders/999999/deliver`, UH_OPERATES, ''],
    ['POST', `${UH}/orders/999999/doorstep`, UH_OPERATES, ''],
    ['POST', `${UH}/orders/999999/attempt`, UH_OPERATES, ''],
    /* WHAT THE OUTCOME DID NOT WAIT FOR (16 December 2026). The name of
       whoever took it, the reason a door produced nothing, the photographs.
       Operates, and for the plainest version of the reason every line in
       this block gives: the driver who tapped is the only person who knows
       any of it. It fills blanks and moves no status. */
    ['POST', `${UH}/orders/999999/proof`, UH_OPERATES, ''],
    /* MAILING A DAY'S PROOFS TO THE CLIENT. Dispatch, not operates: a
       courier has no business sending a pharmacy's billing records to
       University Health, and this is the only UH route that puts anything
       in front of them without one of our own people choosing to. There is
       no `dispatcher` role in this application; the design this came from
       guarded on one. */
    /* ADMIN ONLY SINCE 18 DECEMBER 2026, where this was UH_DISPATCH. Four
       people hold `lead` across all nine counters, and what this sends is
       a day's proofs to University Health over the company's name. The
       status read is narrowed with it: its only caller is the button. */
    ['POST', `${UH}/pod-email`, UH_STAFF, 'sends the day to the client'],
    ['GET', `${UH}/pod-email/status?siteId=1&serviceDate=2026-12-14`, UH_STAFF, 'and says when it last went'],
    /* A better photograph of a delivery already recorded. Operates rather
       than dispatch for the same reason every other line here does: the
       person who took the bad photograph is the person standing where a
       good one can be taken. It moves no status. */
    ['POST', `${UH}/orders/999999/evidence`, UH_OPERATES, 'the form photo was no good'],
    /* AND THE REPAIR FOR THE RECORDS WRITTEN BEFORE THAT ROUTE REPLACED
       ANYTHING. Amendments taken before 7 December 2026 left the old
       photograph bound, so those deliveries hold two; this destroys the
       extras across the whole project in one pass.

       STAFF, not operates. Everything else in this block is one person
       repairing one stop they are standing at. This is a fortnight of
       somebody else's records and it deletes objects out of the bucket,
       which is not part of carrying a load. */
    ['POST', `${UH}/orders/replaced-photos/purge`, UH_STAFF, 'the two-forms repair'],

    /* --- runs and the pharmacy counter. */
    ['POST', `${UH}/runs`, UH_DISPATCH, 'the Site Manager IS dispatch since 7.20'],
    ['GET', `${UH}/runs`, UH_DISPATCH_AND_COURIER, ''],
    ['GET', `${UH}/runs/export.xlsx`, UH_DISPATCH_AND_COURIER, 'a courier exports their own runs, as on screen; no rate or price is in it'],
    ['GET', `${UH}/runs/mine`, UH_DISPATCH_AND_COURIER, ''],
    /* Delivery History. A courier reads their OWN finished work: the
       username comes from the session and there is no parameter to
       change, so this cannot become a way to read the patients another
       driver delivered to. Staff may call it too, and get their own. */
    ['GET', `${UH}/runs/history`, UH_DISPATCH_AND_COURIER, 'what I have already delivered'],

    /* --- shifts (ticket 6.3). A courier starts and ends their own; only
       dispatch ends somebody else's, which is the escape hatch for a driver
       who cannot hand packages back because the pharmacy has shut. */
    ['POST', `${UH}/shifts/start`, UH_OPERATES, 'go on shift'],
    ['POST', `${UH}/shifts/end`, UH_OPERATES, 'go off shift'],
    ['GET', `${UH}/shifts/mine`, UH_OPERATES, 'am I on shift, and what am I still carrying'],
    ['GET', `${UH}/shifts`, UH_STAFF, 'who is out there'],
    ['GET', `${UH}/shifts/export.xlsx`, UH_STAFF, 'hours, beside the drivers record'],
    ['POST', `${UH}/shifts/999999/end`, UH_STAFF, "end somebody else's shift"],
    /* The roster screen's switch (10 November 2026). The same two acts named
       by driver rather than by shift id, because a dispatcher looking at the
       roster has a name in front of them and not a shift number. A courier
       switching THEMSELVES on has its own route above and must not be able
       to switch anybody else.

       UH_DISPATCH, and it shipped on UH_STAFF the day before. `lead` is the
       dispatch role here -- one person, all eight counters, the person
       actually at the board at noon -- and a control for staffing the pool
       held by somebody who is not staffing the pool gets used by ringing
       somebody. It is the same set as the roster rows below, which is the
       point: this button lives on that screen.

       WHAT DID NOT MOVE WITH IT: `GET /shifts` and the hours export above
       stay on UH_STAFF. That export is a pay document, and the line these
       rows draw is that a lead sees the operation and not the commercials. */
    ['POST', `${UH}/shifts/for/nobody/start`, UH_DISPATCH, 'put a driver on shift from the roster'],
    ['POST', `${UH}/shifts/for/nobody/end`, UH_DISPATCH, 'take a driver off shift from the roster'],

    /* --- the Driver Terms of Service (30 December 2026). A driver reads
       and answers for THEMSELVES -- the username is the session's and
       there is no way to accept for anybody else. Dispatch may see who
       stands where, because the roster switch refuses an unaccepted
       driver and that should not be the first they hear of it. Publishing
       is an administrator's act. */
    ['GET', `${UH}/terms/mine`, UH_OPERATES, 'the current terms, and whether I have accepted them'],
    ['POST', `${UH}/terms/accept`, UH_OPERATES, 'I accept, for myself only'],
    ['POST', `${UH}/terms/decline`, UH_OPERATES, 'I decline, and dispatch is told'],
    ['GET', `${UH}/terms/acceptances`, UH_DISPATCH, 'who has accepted the current version'],
    ['GET', `${UH}/terms`, UH_STAFF, 'every version published'],
    ['POST', `${UH}/terms`, UH_STAFF, 'publish a version'],

    /* --- the standing roster (28 October 2026). Which pharmacy each driver
       works from, which is what lets the board staff a proposed wave with
       names instead of asking for twenty-three decisions at noon.

       DISPATCH, WHICH INCLUDES LEADS. A site manager knows who drives from
       their own counter, and making them ring an administrator to record it
       is how the record stops matching the car park. Not couriers: it names
       every driver on the contract and where each one is based, which is a
       staff list rather than anybody's own work. */
    ['GET', `${UH}/roster`, UH_DISPATCH, 'who drives from which pharmacy'],
    ['PUT', `${UH}/roster/nobody`, UH_DISPATCH, "set a driver's home pharmacy"],
    /* And their telephone number (3 November 2026), on the same screen and
       behind the same roles. It writes a column on `users`, which is a
       platform field reached from a project route -- so the route itself
       checks that the person is a courier or a lead ON THIS PROJECT before
       it writes, and a lead cannot reach anybody else's row through it. */
    ['PUT', `${UH}/roster/nobody/contact`, UH_DISPATCH, "set a driver's phone number"],

    /* --- asking for work (tickets 6.4 and 6.5). A courier browses and asks;
       only dispatch decides, and only dispatch runs the sweep. */
    /* Asking for work went on 16 October 2026: dispatch assigns everything,
       so the seven routes that let a courier browse and request were deleted
       rather than left reachable. What survives is the sweep, which is the
       opposite feature -- the platform handing out what nobody was given. */
    ['GET', `${UH}/escalation`, UH_STAFF, 'is the sweep automatic'],
    ['POST', `${UH}/escalation/sweep`, UH_STAFF, 'hand out what nobody has'],

    /* --- tracking (tickets 6.6 and 6.7). A courier posts their own fixes and
       can read nobody's track, not even their own: a map of where they were
       all day is a thing to be asked for, not a screen to browse. */
    ['POST', `${UH}/tracking`, UH_OPERATES, 'send my own fixes, only while on shift'],
    ['GET', `${UH}/tracking/live`, UH_STAFF, 'who is where, now, with the age of each fix'],
    ['GET', `${UH}/tracking/999999`, UH_STAFF, "one shift's track, and it writes an audit row"],

    /* --- being told (ticket 6.8). Every member reads their own and only
       their own: the query is keyed on the session, so there is no id to
       change. A phone belongs to a person, so push devices are not scoped to
       a project at all. */
    ['GET', `${UH}/notifications`, UH_MEMBER, 'what I was told'],
    ['POST', `${UH}/notifications/read`, UH_MEMBER, 'mark mine read'],
    /* Which kinds I want. Mine, keyed on the session with no id in the path,
       so there is no shape of request that reads or changes somebody else's
       -- and the catalogue offered is the one for the caller's own role, so
       nobody is shown a switch that cannot change anything. */
    ['GET', `${UH}/notifications/prefs`, UH_MEMBER, 'the switches for my role'],
    ['PUT', `${UH}/notifications/prefs`, UH_MEMBER, 'change some of them'],

    /* The live feed behind the bell. A window onto nine counters and every
       courier, so it is staff only: a pharmacy sees their own deliveries in
       their own portal and a courier has their own run. A lead sees the
       counters their membership names. */
    ['GET', `${UH}/activity`, UH_LEAD_BOARD, 'what has just happened'],
    ['POST', '/api/me/push-devices', SIGNED_IN, 'this phone will take push'],
    ['DELETE', '/api/me/push-devices/999999', SIGNED_IN, 'it will not any more'],
    /* No role row: the check is per order, inside, because a pharmacy may
       read its own deliveries and nobody else's. uh-order-messages covers it. */
    ['GET', `${UH}/threads/999999`, UH_MEMBER, 'a thread is scoped to the order, not to a role'],
    ['POST', `${UH}/threads/999999`, UH_MEMBER, 'same check, same place'],
    ['GET', `${UH}/runs/propose`, UH_DISPATCH, 'the shape of the whole day across every counter, which no single pharmacy may read'],
    ['POST', `${UH}/sort/lookup`, UH_SORT,
        'a phone number off a waybill, back a driver; the counter sorts its own packages'],
    ['GET', `${UH}/runs/split`, UH_DISPATCH, 'the whole list at one counter, and who is on shift to carry it'],
    ['POST', `${UH}/runs/split/apply`, UH_DISPATCH, 'creates runs and assigns drivers, which is dispatch and nobody else'],
    ['GET', `${UH}/runs/999999`, UH_DISPATCH_AND_COURIER, ''],
    ['GET', `${UH}/runs/999999/manifest.xlsx`, UH_DISPATCH_AND_COURIER,
        'a driver’s own stops, scoped exactly as reading the run is'],
    ['PATCH', `${UH}/runs/999999`, UH_DISPATCH, ''],
    ['POST', `${UH}/runs/999999/stops`, UH_REASSIGN, 'scoped to the sites on the membership, which for the Site Manager is all eight'],
    ['DELETE', `${UH}/runs/999999/stops/999999`, UH_REASSIGN, ''],
    ['PUT', `${UH}/runs/999999/sequence`, UH_DISPATCH, ''],
    ['POST', `${UH}/runs/999999/sequence/auto`, UH_DISPATCH, ''],

    /* --- medication coming back. */
    ['GET', `${UH}/returns`, UH_DISPATCH_AND_COURIER, 'handling what came back is half the site manager role'],
    /* STAFF ONLY, unlike every other route in this block. A courier's
       own load is GET /returns with no argument; this one answers
       "who is still carrying something" across the contract, which is
       what their colleagues are holding. It exists because staff have
       to name whose load they mean and the screen had no way to ask. */
    ['GET', `${UH}/returns/outstanding`, UH_DISPATCH, 'who still has undelivered medication, for whoever is taking it back'],
    ['POST', `${UH}/returns`, UH_DISPATCH_AND_COURIER, ''],

    /* --- the dispatch board: every patient address in the contract on one
       screen. Couriers see their own run instead. */
    ['GET', `${UH}/board`, UH_LEAD_BOARD, 'the screen the lead role exists for, scoped to their sites'],

    /* --- what the pharmacy sees. The only endpoints a client viewer may
       reach, and each one narrows to the sites that viewer is scoped to. */
    /* Karthik Munnam's reporting list, read by the client themselves and
       scoped to the pharmacies their membership names. */
    ['GET', `${UH}/client/reports`, UH_CLIENT_VIEW, ''],
    ['GET', `${UH}/client/summary`, UH_CLIENT_VIEW, ''],
    ['GET', `${UH}/client/drivers`, UH_CLIENT_VIEW,
        'who is carrying this counter’s own deliveries, and which stops: first names, their own stops and their own counts, nothing to press. Answered for every viewer in this column, but with lanes only for a counter -- the contract manager, billing and our own staff get an empty list and forCounter false'],
    ['GET', `${UH}/client/orders`, UH_CLIENT_VIEW, ''],
    /* The same reach as the list it mirrors, and that is the point: it is the
       same query through gatherOrders. It carries patient names and addresses
       out as a file, deliberately (6 October 2026), so the row that matters
       is this one being UH_CLIENT_VIEW and not anything wider. */
    ['GET', `${UH}/client/orders.xlsx`, UH_CLIENT_VIEW, 'the deliveries as a spreadsheet, patient data included'],
    /* THE SAME SPREADSHEET AND THE PROOF OF EVERY DELIVERY IN IT, which is
       the largest quantity of patient data that leaves this system in one
       act: every patient, address, signature and doorstep photograph in the
       range. Same reach as the list and the spreadsheet, for the same reason
       -- one query through gatherOrders, scoped by the membership and never
       by the query string. A row wider than this one would hand a courier,
       or a pharmacy's neighbour, a month of somebody else's patients in a
       single click. */
    /* THE ONE ROUTE ON THIS ROUTER DISPATCH MAY CALL. Widened 22 November
       2026: when University Health ring about a week's proofs it is
       dispatch who answer, and the alternative was a second bundler on the
       orders router -- which is how the two proof-of-delivery documents
       drifted apart before pod-photos.ts. A lead is still scoped by their
       membership's siteIds inside it, exactly as a pharmacy is. */
    ['GET', `${UH}/client/orders-with-pod.zip`, UH_CLIENT_EXPORT, 'the deliveries and every proof of delivery, patient data included'],
    ['GET', `${UH}/client/orders/999999`, UH_CLIENT_VIEW, ''],
    ['GET', `${UH}/client/orders/999999/pod.pdf`, UH_CLIENT_VIEW, ''],
    /* The doorstep photograph. Same viewers as the delivery it belongs to,
       and deliberately NOT the core/files routes, which are admin and courier
       only: a pharmacy may see the photograph of their own delivery and has
       no business enumerating the day's files. */
    ['GET', `${UH}/client/orders/999999/photo`, UH_CLIENT_VIEW, ''],
    /* Identification, where the pharmacy stamped the form. Its own row and
       its own audit action: reading a government ID should be a deliberate
       act, not a side effect of opening a delivery. */
    ['GET', `${UH}/client/orders/999999/id-photo`, UH_CLIENT_VIEW, ''],
    /* The signed part 3, proving undelivered medication reached a counter.
       Its own row and its own audit action for the same reason as the one
       above: "who checked that a return actually happened" is asked during
       a dispute and should be answerable on its own. */
    ['GET', `${UH}/client/orders/999999/return-form`, UH_CLIENT_VIEW, ''],
    /* The signed sheet for the attempt. Addendum 1 bills the attempt, so the
       client paying for it may read the evidence behind the line. */
    ['GET', `${UH}/client/orders/999999/attempt-photo`, UH_CLIENT_VIEW, ''],

    /* --- the contract manager resetting their own counters' passwords
       (modules/uh/portal-reset.ts), which is what replaced the forced
       password change on 9 October 2026.

       NOBODY IN THIS TABLE MAY CALL THESE, AND THAT IS THE ASSERTION. The
       authority is a `mayResetPortalPasswords` setting on the caller's own
       membership, and matrix.pharmacy is created with `settings: {}` like
       every other principal here. So an empty list is not a gap: it pins
       that an ordinary pharmacy counter cannot reach the endpoint, which is
       the regression that would matter, and that project and platform
       administrators are refused it too -- they have the admin reset
       endpoint, which is audited as Izy doing it rather than the client.

       The positive case needs a principal this table does not have, and is
       covered properly in test/uh-portal-reset.test.mjs: who a manager may
       reset, who they may not, and that an Izy account can never appear. */
    ['GET', `${UH}/portals`, [], 'the counters a manager may reset; the capability is a membership setting'],
    ['POST', `${UH}/portals/nobody/password`, [], 'rotating the password of one counter'],

    /* --- the shadow week's log (ticket 5.2). A courier can report what they
       see at the door; reviewing and closing is a judgement about the
       contract and is not theirs to make. */
    ['POST', `${UH}/discrepancies`, UH_DISPATCH_AND_COURIER, 'anybody who notices'],
    ['GET', `${UH}/discrepancies/export.xlsx`, UH_DISPATCH, 'the disputes, as a file. No money in it, unlike the drivers export'],
    ['GET', `${UH}/discrepancies`, UH_DISPATCH, 'the log, and closing one is a dispatch judgement'],
    ['GET', `${UH}/discrepancies/summary`, UH_DISPATCH, 'the go-live question'],
    ['PATCH', `${UH}/discrepancies/999999`, UH_DISPATCH, 'closing one is a judgement about whether the contract was affected'],

    /* --- go-live (ticket 5.3). Reading the readiness check is for anybody
       running the contract; recording a report as sent to University Health
       is a statement to the client and belongs to the people accountable for
       one. */
    ['GET', `${UH}/go-live`, UH_STAFF, 'what is in the way'],

    /* --- performance against the contract. */
    ['GET', `${UH}/reports/sent`, UH_STAFF, 'what we have told University Health'],
    ['POST', `${UH}/reports/sent`, UH_MANAGE, 'record the daily report as sent'],
    ['GET', `${UH}/reports/sla`, UH_DISPATCH, 'completion and on-time are what the operation is run against'],
    ['GET', `${UH}/reports/sla.xlsx`, UH_DISPATCH, ''],

    /* --- money. Reading an invoice is the contract's revenue; issuing one is
       a document that leaves the building. */
    ['GET', `${UH}/invoices`, UH_BILLING_READ, 'the partner who pays it sees only what we have sent'],
    ['GET', `${UH}/invoices/999999`, UH_BILLING_READ, ''],
    ['GET', `${UH}/invoices/999999/invoice.xlsx`, UH_BILLING_READ, ''],
    ['GET', `${UH}/invoices/999999/invoice.pdf`, UH_BILLING_READ, ''],
    /* THE PROOF BEHIND A BILLED LINE, which is the second half of what a
       billing partner is for: an invoice says a delivery happened and this
       is the document that shows it did. Scoped by the invoice rather than
       by the order, so the set they can reach is exactly the set we charged
       them for -- see the note above the routes in modules/uh/invoices.ts.
       Patient data, so both rows carry it into the audit. */
    ['GET', `${UH}/invoices/999999/orders/999999/pod.pdf`, UH_BILLING_READ,
        'one line’s proof, and only if that line is on that invoice'],
    ['GET', `${UH}/invoices/999999/proofs.zip`, UH_BILLING_READ,
        'every proof on one invoice, patient data included'],
    /* NOT UH_BILLING_READ, and the one row in this block where that matters.
       "Export without billing" prices any range at all, today included, over
       deliveries no invoice covers. It is the contract's unbilled revenue,
       and it shared a gate with the documents above only because that gate
       used to mean `admin`. See priceAnyRange in modules/uh/invoices.ts. */
    ['GET', `${UH}/invoices/export.xlsx?from=2026-06-01&to=2026-06-07`, UH_STAFF,
        'every priced delivery in any range, billed or not. NOT the billing partner'],
    ['POST', `${UH}/invoices`, UH_MANAGE, ''],
    ['POST', `${UH}/invoices/999999/adjustments`, UH_MANAGE, ''],
    ['DELETE', `${UH}/invoices/999999/adjustments/999999`, UH_MANAGE, ''],
    ['POST', `${UH}/invoices/999999/issue`, UH_MANAGE, ''],
    ['POST', `${UH}/invoices/999999/paid`, UH_MANAGE, ''],
    ['POST', `${UH}/invoices/999999/void`, UH_MANAGE, ''],
    ['DELETE', `${UH}/invoices/999999`, UH_MANAGE,
        'only one that was never issued; anything the hospital has seen is voided, not removed'],

    /* --- doorstep photographs, which are PHI in a bucket. */
    ['POST', `${UH}/files`, UH_OPERATES, ''],
    ['GET', `${UH}/files`, UH_OPERATES, ''],
    ['GET', `${UH}/files/999999`, UH_OPERATES, ''],
    ['POST', `${UH}/files/999999/stored`, UH_OPERATES, ''],
    ['GET', `${UH}/files/status/check`, UH_OPERATES, ''],
];

const REFUSED = [401, 403];
/* What the guards say when they turn somebody away. A sign-in endpoint that
 * answers 401 says something else entirely. */
const GUARD_MESSAGES = ['Not authenticated', 'Not a member of this project', 'Admin access required', 'Requires project role'];

async function callAs(principal, method, path, kind) {
    /* Logout would end the caller's session and make every later row a 401,
       so it is answered on a session nobody else is using. */
    const agent = kind === LOGOUT && principal !== 'anon' ? await freshSession(principal) : who[principal];
    const req = agent[method.toLowerCase()](path);
    return method === 'GET' || method === 'DELETE' ? req.send() : req.send({});
}

async function freshSession(principal) {
    const a = srv.agent();
    await a.post('/api/login').send(CREDENTIALS[principal]);
    return a;
}

function reachedTheHandler(res) {
    const body = String(res.text ?? '');
    if (res.status === 403) return false;
    if (res.status === 401 && GUARD_MESSAGES.some((m) => body.includes(m))) return false;
    return true;
}

describe('the access control matrix', () => {
    for (const [method, path, allowed, note, kind] of MATRIX) {
        const denied = PRINCIPALS.filter((p) => !allowed.includes(p));
        const title = `${method} ${path}${note ? ` (${note})` : ''}`;

        it(`${title}: ${allowed.join(', ')}`, async () => {
            for (const principal of allowed) {
                const res = await callAs(principal, method, path, kind);
                const why = `${principal} should be allowed ${method} ${path}, got ${res.status} ${res.text?.slice(0, 120)}`;
                if (kind === SIGN_IN) expect(reachedTheHandler(res), why).toBe(true);
                else expect(REFUSED, why).not.toContain(res.status);
            }
            for (const principal of denied) {
                const res = await callAs(principal, method, path, kind);
                /* A denied caller must be refused, not answered. 404 here means
                   the route decided what exists before it decided who asked. */
                expect(REFUSED, `${principal} should be refused ${method} ${path}, got ${res.status} ${res.text?.slice(0, 120)}`)
                    .toContain(res.status);
            }
        });
    }
});

/* --------------------------------------------------------------- coverage */

describe('the matrix covers the application', () => {
    it('has a row for every route mounted', () => {
        const mounted = [];
        const walk = (layer) => {
            if (layer.route) {
                for (const m of Object.keys(layer.route.methods)) {
                    if (m !== '_all') mounted.push(`${m.toUpperCase()} ${layer.route.path}`);
                }
                return;
            }
            if (layer.handle?.stack) for (const l of layer.handle.stack) walk(l);
        };
        for (const l of (srv.app.router?.stack ?? [])) walk(l);

        /* Express 5 does not keep the mount prefix on a layer, so the
           comparison is on method and the path the router itself declares.
           That is enough: adding, removing or renaming any endpoint changes
           this multiset and brings somebody back to the table above. */
        const suffix = (path) => {
            let p = path;
            /* A QUERY STRING IS NOT PART OF THE ROUTE. A row that has to send
               parameters to be worth calling -- the billing range export
               needs a from and a to, or it answers 400 and proves nothing
               about who may call it -- would otherwise never match the
               path the router declares, and the row would read as a missing
               endpoint rather than a covered one. */
            p = p.replace(/\?.*$/, '');
            // Strip the mount, so what is left is what the router declares.
            p = p.replace(/^\/api\/projects\/[a-z]+\/tvhs(?=\/|$)/, '');
            p = p.replace(/^\/api\/projects\/[a-z]+\/uh\/[a-z-]+(?=\/|$)/, '');
            p = p.replace(/^\/api\/projects\/[a-z]+\/settings(?=\/|$)/, '');
            p = p.replace(/^\/api\/projects\/[a-z]+\/driver-applications(?=\/|$)/, '');
            p = p.replace(/^\/api\/password-reset(?=\/|$)/, '');
            p = p.replace(/^\/api\/projects\/[a-z]+$/, '/api/projects/:p');
            // A parameter is a parameter, however it is named or filled in.
            p = p.replace(/\/memberships\/[a-z]+/g, '/memberships/:p');
            p = p.replace(/\/:[A-Za-z]+/g, '/:p');
            p = p.replace(/\/(999999|nope|nobody)(?=\/|$)/g, '/:p');
            return p === '' ? '/' : p;
        };

        const tally = (list) => {
            const m = new Map();
            for (const k of list) m.set(k, (m.get(k) ?? 0) + 1);
            return m;
        };

        // The synthetic error routes exist only under NODE_ENV=test.
        const key = (entry) => {
            const [method, ...rest] = entry.split(' ');
            return `${method} ${suffix(rest.join(' '))}`;
        };
        const actual = tally(mounted.filter((r) => !r.includes('/api/_test/')).map(key));
        const declared = tally(MATRIX.map(([method, path]) => key(`${method} ${path}`)));

        const missing = [];
        for (const [key, count] of actual) {
            const have = declared.get(key) ?? 0;
            if (have < count) missing.push(`${key}: mounted ${count}, in the matrix ${have}`);
        }
        const extra = [];
        for (const [key, count] of declared) {
            const have = actual.get(key) ?? 0;
            if (count > have) extra.push(`${key}: in the matrix ${count}, mounted ${have}`);
        }

        expect(missing, 'endpoints with no row in the access matrix: add one saying who may call them').toEqual([]);
        expect(extra, 'rows in the access matrix for endpoints that no longer exist: remove them').toEqual([]);
    });
});
