/* Landing page for a project that has no module screens yet (UH until the
   dispatch module ships in Phases 1 and 2). Members see the project and
   their role; the TVHS project never lands here because its route mounts
   the legacy app directly. */

import { Link, Navigate, useParams } from 'react-router-dom';
import { useAuth } from '../app/auth';
import { Sites } from './uh/Sites';
import { Pricing } from './uh/Pricing';
import { ListImport } from './uh/ListImport';
import { ListDrops } from './uh/ListDrops';
import { NewOrder } from './uh/NewOrder';
import { ProjectSettings } from './ProjectSettings';

const ROLE_LABEL: Record<string, string> = {
    admin: 'Admin and dispatch', lead: 'Site manager', courier: 'Driver', pharmacy: 'Pharmacy staff',
};

export function ProjectHome() {
    const { code = '' } = useParams();
    const { projects } = useAuth();
    const project = projects.find((p) => p.code === code);

    if (!project) {
        return (
            <>
                <h1>Project not available</h1>
                <p className="izy-sub">You are not a member of <code>{code}</code>, or it does not exist.</p>
                <Link className="izy-btn secondary" to="/">Back to projects</Link>
            </>
        );
    }

    /* TWO ROLES RUN THE OPERATION from ticket 7.20: an administrator, and
       one site manager who dispatches, handles what comes back and talks to
       drivers on site. The manager sees the operation; this flag is what
       the commercials hang off, and it stays admin-only. */
    const canManage = project.role === 'admin';
    /* TAKING THE DAY'S LIST IN IS DISPATCH, and dispatch is the site manager.

       This read `canManage`, so the one screen that starts the day was the
       one thing the person who runs the day could not touch -- they had the
       board, the runs, the reassignment and every order, and no way to put
       work on any of it. The lists mostly arrive by email for dispatch to
       upload rather than through the portal, so that was the whole job
       waiting on an administrator.

       Which counters they may upload for is their membership's scope, on the
       server. This flag only decides what the page offers.

       Named `canDispatch` rather than `canImport` since 7 November: it also
       decides the driver roster now, and a flag named after one screen is a
       flag somebody reuses on a second and then renames nothing. */
    const canDispatch = canManage || project.role === 'lead';

    /* A courier gets their run and nothing else. The rest of this page is
       sites, pricing, settings and the whole day's list of patient addresses,
       none of which is theirs to see. */
    if (project.role === 'courier') return <Navigate to={`/projects/${project.code}/my-run`} replace />;

    /* Pharmacy staff get their own deliveries and nothing else. This page is
       our sites, our rate card, our settings and every pharmacy's patients;
       none of it is theirs. */
    if (project.role === 'pharmacy') return <Navigate to={`/projects/${project.code}/deliveries`} replace />;

    return (
        <>
            <h1>{project.name}</h1>
            <p className="izy-sub"><code>{project.code}</code> · {project.timezone} · your role: {ROLE_LABEL[project.role] ?? project.role}</p>

            {/* FIRST, because it is why anybody opens this page.
                It used to be last: underneath the STAT form, the import, nine
                pharmacies, a nine-row rate card and a twelve-row settings
                table. Somebody coming in to see who is running late scrolled
                past sixty rows of reference data that changes twice a year to
                reach the one link they wanted. Order by how often a thing is
                needed, not by how the components were written. */}
            <nav className="izy-card izy-quick" aria-label="Dispatch">
                <Link className="izy-btn" to={`/projects/${project.code}/board`}>Open the board</Link>
                <Link className="izy-btn secondary" to={`/projects/${project.code}/orders`}>Search orders</Link>
                {/* ───── THE SORT BENCH, SECOND, BECAUSE OF WHEN IT IS USED.
                    It shipped on 21 November reachable only from the
                    pharmacy rail, which is the one rail an administrator
                    never sees -- so the page existed and nobody running
                    dispatch could find it.

                    It belongs up here rather than among the reporting
                    links below. Everything under this is read while
                    answering a question about the contract; this is used
                    standing at the bench with a parcel in one hand, in the
                    same half hour as the board, and a shortcut that has to
                    be scrolled to is a shortcut nobody uses.

                    Dispatch, not admin alone: `lead` is this contract's
                    dispatcher and the server admits them. */}
                {canDispatch && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/sort`}>Sort packages</Link>
                )}
                {/* ───────────────────── THE ROW IS WHAT THE ROLE DOES
                    Performance, Discrepancies, Returns and the client's view
                    came off dispatch's row on 7 November at the owner's
                    direction. They are reporting and client-facing screens:
                    read when somebody is answering a question about the
                    contract, not while running a day.
                    NOTHING WAS TAKEN AWAY BUT THE SHORTCUT. Every one of
                    these endpoints still admits a lead and every page still
                    loads at its own URL. This row is a shortcut list, and a
                    shortcut nobody uses is clutter on the screen somebody
                    opens forty times a day. */}
                {/* PERFORMANCE IS BACK ON DISPATCH'S ROW, 18 November 2026,
                    at the owner's direction -- the same direction that took
                    it off on 7 November, reversed with eleven days of the
                    contract actually running behind it.

                    It was never an access change in either direction: the
                    endpoint has admitted a lead throughout and the page has
                    always loaded at its own URL. What was removed was the
                    shortcut, on the argument that reporting is read while
                    answering a question about the contract rather than
                    while running a day. In practice the people answering
                    those questions are the people on the desk. */}
                {/* PATIENT TEXTING, BEHIND ONE DOOR.
                    Both pages sat here side by side for a day, on the
                    argument that adjacency was the cheapest way to say one
                    is not the other. It read instead as two things to
                    choose between, which is what the owner removed on
                    1 December 2026: "Patient Texts is enough".

                    THE REPLIES PAGE IS UNTOUCHED. Its route, its screen and
                    the webhook that fills it are all exactly as they were;
                    only this button is gone. It is one press further in,
                    from the sentence at the top of Patient texts -- which
                    is a better place to learn the difference between the
                    two than a pair of buttons whose labels cannot explain
                    it. Nothing here should grow a second patient-texting
                    link without that sentence going first. */}
                {canDispatch && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/patient-texts`}>Patient texts</Link>
                )}
                {canDispatch && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/reports`}>Performance</Link>
                )}
                {canManage && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/discrepancies`}>Discrepancies</Link>
                )}
                {/* Undelivered medication going back to the pharmacy that
                    issued it. Half of what the site manager role exists for,
                    and it was missing from this page entirely. */}
                {canManage && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/returns`}>Returns</Link>
                )}
                {/* What each driver delivered, and -- for an administrator --
                    what it comes to. The site manager gets the same page with
                    the money stripped out by the server, not hidden by the
                    screen.

                    OFF DISPATCH'S ROW, 18 November 2026, at the owner's
                    direction, the same way Discrepancies and Returns came
                    off on 7 November: this row is a shortcut list, and a
                    shortcut nobody uses is clutter on the screen somebody
                    opens forty times a day.

                    IT IS NOT AN ACCESS CHANGE, and that distinction is the
                    one to keep straight here. GET /uh/drivers and
                    /uh/drivers/:username are `dispatchOnly` -- admin plus
                    lead -- so the page still loads at its own URL for
                    anybody on the desk who has the link. Closing that is a
                    change to the server, not to this file, and nobody has
                    asked for it. */}
                {canManage && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/drivers`}>Drivers record</Link>
                )}
                {/* Which pharmacy each driver works from. Read before a wave
                    rather than during one: it is what lets the board offer
                    each proposed run to somebody who drives that counter,
                    instead of asking for twenty-three decisions at noon. */}
                {/* THE SERVER ALWAYS LET DISPATCH IN HERE. GET and PUT on
                    /roster are UH_DISPATCH -- lead plus admin -- and only
                    this link was drawn tighter, so the person who plans the
                    waves could not see which pharmacy each driver works
                    from. That is the thing that lets the board offer a
                    proposed run to somebody who drives that counter. */}
                {canDispatch && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/roster`}>Driver roster</Link>
                )}
                {canManage && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/invoices`}>Invoices</Link>
                )}
                {/* People, not deliveries, and the only thing on this row
                    that somebody is waiting on us for. */}
                {canManage && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/applications`}>Driver applications</Link>
                )}
                {/* Staff see exactly what the client sees. A portal nobody on
                    our side ever looks at is a portal nobody can answer a
                    question about. */}
                {canManage && (
                    <Link className="izy-btn secondary" to={`/projects/${project.code}/deliveries`}>The client&apos;s view</Link>
                )}
            </nav>

            {/* WHAT HAS COME IN, ABOVE WHAT TO DO WITH IT. A pharmacy hands
                a spreadsheet over here and nothing happens to it; dispatch
                downloads it and brings it in through the panel below. The
                order on the page is the order of the work. */}
            <ListDrops
                projectCode={project.code}
                timezone={project.timezone}
                canHandle={canDispatch}
                canUpload={canDispatch}
            />

            {/* The daily job, so it stays open. */}
            <ListImport projectCode={project.code} timezone={project.timezone} canImport={canDispatch} canWithdraw={canDispatch} canDelete={canManage} />

            {/* Everything below folds away and remembers that it did. These
                are reference and occasional work: a phone order, the site
                list, the rate card, the contract parameters. */}
            {/* Dispatch takes a STAT by phone and may remove one it
                mistyped. Still two flags: they are the same answer today
                and the server decides each separately, so a change to one
                must not quietly move the other. */}
            <NewOrder
                projectCode={project.code}
                timezone={project.timezone}
                canCreate={canDispatch}
                canDelete={canDispatch}
            />
            <Sites projectCode={project.code} canManage={canManage} />
            <Pricing projectCode={project.code} />
            <ProjectSettings projectCode={project.code} />

            <p className="izy-muted izy-footnote">
                {/* This was a card headed "Not here yet". A whole card, with a
                    border and a heading, to say one thing is missing. It is a
                    footnote, so it looks like one. */}
                Address lookup is not switched on, so pharmacies have no coordinates, a run cannot be ordered
                by distance, and out-of-area miles cannot be measured. Everything else here is in use.
                Admins enrol staff and couriers from <Link to="/users">Users</Link>.
            </p>
        </>
    );
}
