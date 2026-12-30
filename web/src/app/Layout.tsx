import { useCallback, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from './auth';
import { SyncStatus } from './SyncStatus';
import { BuildStamp, FreshBuild } from './FreshBuild';
import { initials } from '../lib/initials';
import { confirmSignOut } from '../lib/outbox';
import { counterName, isCourierOnly, isFinanceOnly, isPharmacyOnly, projectHref } from '../lib/pharmacy';
import { displayName, handleUnder } from '../lib/people';
import { rememberedFlag, rememberFlag } from '../lib/remember';
import { DriverBrowserNotice, DriverTabs, DriverTopBar } from './DriverShell';
import { TermsGate } from './TermsGate';
import { Bell } from './Bell';

/* ROLE_LABEL used to sit here, declared and never read. It was left behind
   when the NavLink's title attribute went (see the comment on the project
   links below). ProjectHome has the copy that is actually used. */

/* Collapsing the rail (ticket 5.14).
 *
 * 240px of furniture on every screen, and the one screen that wants the width
 * most is the board: two columns of lanes that reflow to one the moment the
 * window is anything but wide. Collapsed it is 60px.
 *
 * IT COLLAPSES TO INITIALS, NOT TO NOTHING. A rail that hides itself entirely
 * takes the navigation with it, so getting to Home costs opening a menu first.
 * Each item keeps the same green circle it has on the sign-in page, so "UP" is
 * the same project in both places.
 *
 * THE LABEL IS HIDDEN FROM THE EYE, NOT FROM THE PAGE. The full text stays in
 * the document as visually-hidden, so every link keeps its accessible name and
 * the rail reads identically to a screen reader whether it is collapsed or
 * not. Replacing "UH Pharmacy Courier" with the letters "UP" in the accessible
 * name would be making the screen worse for the person who can least afford
 * it, in exchange for pixels they do not have.
 *
 * NOT OFFERED ON A PHONE. Under 900px the rail is already a compact row along
 * the top rather than a column, and there is no horizontal space to win.
 */
const RAIL = 'side.collapsed';

export function Layout() {
    const { user, projects, signOut } = useAuth();
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const [collapsed, setCollapsed] = useState(() => rememberedFlag(RAIL, false));
    /* A pharmacy counter gets its own rail. See lib/pharmacy.ts for why this
       is a shared answer rather than a check made here. */
    const pharmacy = isPharmacyOnly(projects);
    /* And a courier on a phone gets the app's shell instead of a rail: top
       bar, screen, three tabs. See DriverShell.tsx, which also explains why
       both bars are in the document at every width and hidden by CSS. */
    const courier = isCourierOnly(projects);
    /* And a billing partner gets a rail with one thing on it. See
       lib/pharmacy.ts, and db/schema/core.ts for what the role is. */
    const finance = isFinanceOnly(projects);
    const contract = projects[0];

    const toggleRail = useCallback(() => {
        setCollapsed((was) => {
            rememberFlag(RAIL, !was);
            return !was;
        });
    }, []);

    if (!user) return null;

    const onSignOut = async () => {
        /* Signing out empties the offline queue, and this is the last point
           at which that can be stopped: see lib/outbox.ts. */
        if (!(await confirmSignOut())) return;
        await signOut();
        navigate('/', { replace: true });
    };

    /** One nav row: the circle the eye reads, the words everything else reads.
     *
     *  `also` widens what counts as being here. A project's link points at the
     *  project's own page, so standing on the board, the orders list or an
     *  invoice lit nothing at all in this rail. That was survivable while
     *  every item was spelled out and the page had a heading; with the rail
     *  collapsed to two letters, nothing highlighted means nothing telling you
     *  which project you are in. */
    const item = (to: string, label: string, opts: { end?: boolean; also?: boolean } = {}) => (
        <NavLink
            key={to}
            to={to}
            end={opts.end ?? false}
            className={({ isActive }) => (isActive || opts.also ? 'active' : '')}
        >
            <span className="izy-nav-ini" aria-hidden="true">{initials(label)}</span>
            <span className="izy-nav-label">{label}</span>
        </NavLink>
    );

    return (
        <div className={`izy${collapsed ? ' is-collapsed' : ''}${courier && contract ? ' izy-courier' : ''}`}>
            <aside className="izy-side">
                <div className="izy-side-top">
                    {/* Whose screen this is. A pharmacist reading
                        "Izy Global Services LLC" in the corner of a page
                        listing their own patients is being told they are a
                        guest in somebody else's system; their counter's name
                        tells them it is theirs. Izy is still named, under
                        Account, as the people who run it. */}
                    <div className="izy-brand">
                        TAG<small>{pharmacy && user ? counterName(user.name) : 'Izy Global Services LLC'}</small>
                    </div>
                    {/* IN THE RAIL, WHICH IS ON EVERY SCREEN AT EVERY WIDTH.
                        A bell that lives on one page is a page somebody has
                        to be standing on, and the whole point of the thing
                        is to reach a dispatcher who is on the board, in the
                        invoices, or in a spreadsheet. It survives the rail
                        being collapsed for the same reason -- see the
                        comment at the top of this file on why collapsing
                        goes to initials rather than to nothing. */}
                    <Bell />
                    <button
                        type="button"
                        className="izy-rail-toggle"
                        onClick={toggleRail}
                        aria-expanded={!collapsed}
                        /* Says what the button does, not what it looks like.
                           There is no text beside it to lean on. */
                        aria-label={collapsed ? 'Expand the menu' : 'Collapse the menu'}
                    >
                        <RailIcon collapsed={collapsed} />
                    </button>
                </div>
                <nav className="izy-nav" aria-label="Main">
                    {finance && projects[0] ? (
                        /* THE BILLING PARTNER'S RAIL.
                        
                           One entry, because there is one screen. No Home:
                           the picker it leads to is a question with one
                           answer, same as a counter's. No Projects section,
                           for the same reason -- an accounts department
                           does not think of a contract as a project.
                        
                           Nothing else is here because nothing else is
                           theirs. The server refuses every other route in
                           the application to this role and the access
                           matrix proves it, so a second entry would be a
                           link to a 403. */
                        <>
                            {item(`/projects/${projects[0].code}/invoices`, 'Invoices')}
                            <div className="izy-nav-title">Account</div>
                        </>
                    ) : pharmacy && projects[0] ? (
                        /* THE COUNTER'S OWN RAIL.
                        
                           No Home, because the picker it leads to is a
                           question with one answer. No Projects section,
                           because a pharmacy has one and does not think of
                           it as a project. What is left is the three things
                           they came to do.
                        
                           Send a list and Pharmacy logins are deliberately
                           NOT here. Both depend on answers the rail does not
                           have -- whether this contract takes lists through
                           the portal, and whether this account is the
                           contract manager -- and a rail that guessed would
                           be offering links the server refuses. They live on
                           the deliveries page, which already reads both off
                           the summary. */
                        <>
                            {item(`/projects/${projects[0].code}/deliveries`, 'Deliveries')}
                            {/* THE BENCH, on a counter's own rail. The people
                                who physically sort the packages into piles
                                are standing here, and a page they cannot
                                reach is a page nobody uses. The server
                                scopes them to their own sites.

                                NOT FOR AN ACCOUNT WITH NO COUNTER. The
                                contract manager and the billing logins are
                                pharmacy memberships covering all nine, and a
                                bench is a physical place: there are no
                                packages in front of them to sort. Off their
                                rail since 22 November 2026, with the other
                                counter tools that were taken off on
                                12 November for the same reason.

                                `=== true`, so a bundle held across a deploy
                                -- or any older server that does not send the
                                field -- leaves the bench where it is rather
                                than taking it from every counter at once. */}
                            {projects[0].overseesContract !== true
                                && item(`/projects/${projects[0].code}/sort`, 'Sort')}
                            {item(`/projects/${projects[0].code}/performance`, 'Performance')}
                            <div className="izy-nav-title">Account</div>
                        </>
                    ) : (
                        <>
                            {item('/', 'Home', { end: true })}
                            <div className="izy-nav-title">Projects</div>
                            {projects.length === 0 && (
                                <span className="izy-muted izy-nav-empty">No projects yet</span>
                            )}
                            {/* No title attribute: it would override the link
                                text as the accessible name and announce the
                                role instead. */}
                            {projects.map((p) => item(
                                projectHref(p.code),
                                p.name,
                                { also: pathname.startsWith(`/projects/${p.code}/`) },
                            ))}
                            <div className="izy-nav-title">Account</div>
                        </>
                    )}
                    {/* "This phone" is a courier's phone. For everybody
                        else the page is a password and a list of sessions,
                        and calling that This phone sends a pharmacist looking
                        for a feature they do not have and should not. */}
                    {item('/devices', user.role === 'driver' ? 'This phone' : 'Your account')}
                    {user.role === 'admin' && (
                        <>
                            <div className="izy-nav-title">Platform</div>
                            {item('/users', 'Users')}
                            {item('/audit', 'Audit log')}
                            {item('/mail-queue', 'Mail queue')}
                        </>
                    )}
                </nav>
                <div className="izy-me">
                    <b>{displayName(user)}</b>
                    {/* The handle only when it says something the name does
                        not. On this contract a driver's username IS their
                        email address, and this rail is on every screen they
                        open -- including one held up at a pharmacy counter.
                        `uh.sitemanager` still shows, because that is not a
                        name and somebody needs to know which account they
                        are in. See lib/people.ts. */}
                    {handleUnder(user) !== null && <span>{handleUnder(user)}</span>}
                    <div style={{ marginTop: 8 }}>
                        <button className="izy-btn secondary small" onClick={() => { void onSignOut(); }}>
                            {/* Collapsed, the word will not fit and the door
                                does. The name stays either way. */}
                            <span className="izy-nav-label">Sign out</span>
                            <span className="izy-nav-ini" aria-hidden="true"><ExitIcon /></span>
                        </button>
                    </div>
                    {/* Which build this is, so "did my fix reach the
                        handset" is a thing somebody can read off the
                        screen rather than something only a grep of the
                        deployed bundle can answer. See FreshBuild.tsx. */}
                    <BuildStamp />
                </div>
            </aside>
            {/* Hidden above 900px, where the rail is the navigation and has
                room to spell itself out. Both of these are the app's shell:
                see DriverShell.tsx. */}
            {courier && contract && (
                <DriverTopBar
                    code={contract.code}
                    contract={contract.name}
                    onSignOut={() => { void onSignOut(); }}
                />
            )}
            <main className="izy-main">
                {/* ABOVE EVERYTHING, because what it warns about is that
                    everything below it may be stale -- including, on a bad
                    day, a driver's own round. A page pinned to a bench
                    phone's home screen never reloads on its own. */}
                <FreshBuild />
                {/* Before anything else on the screen, and only for somebody
                    who drives: on an iPhone the camera works in Safari and
                    nowhere else, and a courier who finds that out at a
                    counter has a package in one hand and no way to record
                    the delivery. See DriverBrowserNotice. */}
                {courier && <DriverBrowserNotice />}
                {/* Above the screen, not tucked into a corner: a courier who
                    cannot tell "sent" from "on this phone" will assume sent. */}
                <SyncStatus />
                {/* And in front of everything, for anybody who drives: the
                    Driver Terms of Service, until the current version is
                    accepted. Renders nothing for everybody else and for a
                    project with none published. See TermsGate.tsx. */}
                {projects.some((p) => p.role === 'courier') && <TermsGate />}
                <Outlet />
            </main>
            {courier && contract && <DriverTabs code={contract.code} />}
        </div>
    );
}

/* Drawn rather than typed, for the same reason as the fold chevron: an arrow
   character is a letter a screen reader reads out, and it renders differently
   on every platform. Decoration beside a real aria-label. */
function RailIcon({ collapsed }: { collapsed: boolean }) {
    return (
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
            <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <line x1="6" y1="2.5" x2="6" y2="13.5" stroke="currentColor" strokeWidth="1.5" />
            <path
                d={collapsed ? 'M9 6.5 L11.5 8 L9 9.5' : 'M11.5 6.5 L9 8 L11.5 9.5'}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

function ExitIcon() {
    return (
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false">
            <path d="M6 2.5 H3.5 A1 1 0 0 0 2.5 3.5 V12.5 A1 1 0 0 0 3.5 13.5 H6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <path d="M9.5 5 L12.5 8 L9.5 11 M12.5 8 H6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}
