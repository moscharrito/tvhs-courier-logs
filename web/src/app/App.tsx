import { Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { useAuth } from './auth';
import { NoticesProvider } from './useNotices';
import { Layout } from './Layout';
import { Loading } from './Loading';
import { Login } from '../pages/Login';
import { Home } from '../pages/Home';
import { Users } from '../pages/Users';
import { UserDetail } from '../pages/UserDetail';
import { Devices } from '../pages/Devices';
import { Audit } from '../pages/Audit';
import { MailQueue } from '../pages/MailQueue';
import { LegacyTvhs } from '../pages/LegacyTvhs';
import { ProjectHome } from '../pages/ProjectHome';
import { Orders } from '../pages/uh/Orders';
import { Sort } from '../pages/uh/Sort';
import { Board } from '../pages/uh/Board';
import { MyRun } from '../pages/uh/MyRun';
import { Stop } from '../pages/uh/Stop';
import { Returns } from '../pages/uh/Returns';
import { ClientPortal } from '../pages/uh/ClientPortal';
import { ClientReports } from '../pages/uh/ClientReports';
import { ClientListUpload } from '../pages/uh/ClientListUpload';
import { PortalLogins } from '../pages/uh/PortalLogins';
import { Drivers } from '../pages/uh/Drivers';
import { Roster } from '../pages/uh/Roster';
import { DriverRecord } from '../pages/uh/DriverRecord';
import { Discrepancies } from '../pages/uh/Discrepancies';
import { PatientReplies } from '../pages/uh/PatientReplies';
import { PatientTexts } from '../pages/uh/PatientTexts';
import { Reports } from '../pages/uh/Reports';
import { Invoices } from '../pages/uh/Invoices';
import { OrderDetail } from '../pages/uh/OrderDetail';
import { Applications } from '../pages/uh/Applications';
import { CameraCheck } from '../pages/CameraCheck';
import { Notifications } from '../pages/Notifications';

function AdminOnly({ children }: { children: JSX.Element }) {
    const { user } = useAuth();
    return user?.role === 'admin' ? children : <Navigate to="/" replace />;
}

/* A DRIVER'S WEB IS THE DRIVER'S APP, AND NOTHING ELSE.
 *
 * Every driver uses the browser for the first month, so the browser has to
 * offer a driver exactly what the phone does -- no more. It did not. A
 * courier signed in on the web could open the dispatch screens by typing
 * the path or by following "Back to orders" from their own delivery, and
 * what they got was an operations console: a filter naming all nine
 * University Health counters, a Courier box inviting them to look somebody
 * else up, Export to Excel, and the contract's on-time figures.
 *
 * NO PATIENT DATA LEAKED, and that is worth stating precisely because it
 * decides what this fix is. The server scopes a courier to their own work
 * in three places -- the order list ANDs `assigned_to_username = me` last,
 * so no query parameter reaches past it; the single order 403s if it is not
 * theirs; pricing is withheld. The board, roster, reports and invoices
 * refuse a courier outright. What the client was leaking was the SHAPE of
 * the operation, and what it was offering was a screen nobody should be
 * handed mid-round.
 *
 * The board was worse than useless: it rendered, asked the server, got 403,
 * and asked again, forever. A driver tapping it got a spinner that never
 * resolved and a request every few seconds.
 *
 * So: a courier gets the driver routes and is sent back to their run from
 * anything else. Allow-list, not deny-list -- a route added later is
 * closed to couriers until somebody decides it is open, which is the right
 * way round for a screen that might carry another person's prescription.
 */
/* The sort bench. A page that needs the project code and nothing else.
 *
 * NOT wrapped in DriverRoutesOnly, and deliberately: that guard sends a
 * courier back to their run, which is right for every other screen here
 * and would be right for this one too -- but the server already refuses
 * a courier on this route, and wrapping it would hide the page from the
 * pharmacy accounts who are the people actually standing at the bench.
 * The server decides; see modules/uh/sort.ts. */
function SortPage() {
    const { code = '' } = useParams();
    return <Sort projectCode={code} />;
}

/* The one screen a role has, for the roles that have one.
 *
 * A courier gets their run, for the reason written at length above. A
 * `finance` membership gets the invoices and nothing else: it is a billing
 * partner reading documents we have already sent them, and every other
 * screen in this application is either an operation they cannot perform or
 * a patient's address they have no reason to hold. The server refuses all
 * of it -- see test/access-matrix.test.mjs -- so what this prevents is not
 * a disclosure but the 403 loop the board taught us about, and a console
 * full of links that go nowhere.
 *
 * NOT A LIST OF ROLES THAT ARE ALLOWED ANYWHERE. `admin`, `lead` and
 * `pharmacy` are absent on purpose: a lead works half this console and a
 * pharmacy has its own rail inside the same shell. Only a role whose entire
 * application is ONE SCREEN belongs here. */
const ONE_SCREEN: Record<string, (code: string) => string> = {
    courier: (code) => `/projects/${code}/my-run`,
    finance: (code) => `/projects/${code}/invoices`,
};

function DriverRoutesOnly({ children }: { children: JSX.Element }) {
    const { code = '' } = useParams();
    const { pathname } = useLocation();
    const { projects } = useAuth();
    const role = projects.find((p) => p.code === code)?.role;
    /* Only a role in ONE_SCREEN is redirected. An unknown code or a project
       the session has not loaded yet falls through to the page, which
       handles both -- bouncing on absent membership would flash a redirect
       on every cold load. */
    const home = role === undefined ? undefined : ONE_SCREEN[role]?.(code);
    /* AND NEVER AWAY FROM THE SCREEN IT IS SENDING THEM TO. The invoices
       route is wrapped in this guard, because a courier has no business
       there either; without this line a finance login would be redirected
       from /invoices to /invoices forever. */
    return home !== undefined && home !== pathname
        ? <Navigate to={home} replace />
        : children;
}

/* The same redirect for a billing partner only, on the screens a DRIVER is
 * supposed to keep.
 *
 * DriverRoutesOnly cannot be used here: it sends a courier to their run, and
 * these are the run. But a `finance` membership has no more business on a
 * driver's screens than on a dispatcher's -- /my-run would mount, ask the
 * server for somebody's round, and get a 403 it has nothing to do with.
 *
 * Two components rather than one with a list, because the two answer
 * different questions and a single parameterised guard would be read as "the
 * roles that are allowed here", which is not what either of them says. The
 * server decides who is allowed; these decide where somebody is sent when
 * they are not.
 *
 * NOT ON /applications, deliberately, and for the reason that screen is not
 * guarded for couriers either: it checks the role itself and answers with a
 * sentence rather than a redirect, which is the better answer for anybody
 * who might legitimately be wondering. */
function BillingPartnerHome({ children }: { children: JSX.Element }) {
    const { code = '' } = useParams();
    const { pathname } = useLocation();
    const { projects } = useAuth();
    const role = projects.find((p) => p.code === code)?.role;
    const home = role === 'finance' ? ONE_SCREEN['finance']?.(code) : undefined;
    return home !== undefined && home !== pathname
        ? <Navigate to={home} replace />
        : children;
}

export function App() {
    const { loading, user } = useAuth();

    if (loading) return <Loading full />;
    /* THE ONE PAGE THAT IS REACHABLE WITHOUT SIGNING IN.
     *
     * A courier whose camera will not work is often about to give up on the
     * app, and making them authenticate before they can find out why is a
     * way of not finding out. It reads the device and shows what it read;
     * it sends nothing, stores nothing and asks the server nothing, so
     * there is nothing behind it to protect. */
    if (!user) {
        return (
            <Routes>
                <Route path="/camera-check" element={<CameraCheck />} />
                <Route path="*" element={<Login />} />
            </Routes>
        );
    }

    /* Everyone lands on the project picker after sign-in and chooses where to
       go.

       INSIDE THE SIGNED-IN BRANCH, so the notification poll starts when
       somebody signs in and stops when they sign out, rather than running
       against the login page. It wraps the routes rather than sitting in
       Layout because a courier's shell and a dispatcher's rail are two
       different trees and the count has to be the same one in both. */
    return (
        <NoticesProvider>
        <Routes>
            <Route path="/projects/tvhs/tvhs/*" element={<LegacyTvhs />} />
            <Route element={<Layout />}>
                <Route path="/" element={<Home />} />
                <Route path="/projects/:code/board" element={<DriverRoutesOnly><Board /></DriverRoutesOnly>} />
                <Route path="/projects/:code/my-run" element={<BillingPartnerHome><MyRun /></BillingPartnerHome>} />
                <Route path="/projects/:code/returns" element={<BillingPartnerHome><Returns /></BillingPartnerHome>} />
                <Route path="/projects/:code/deliveries" element={<DriverRoutesOnly><ClientPortal /></DriverRoutesOnly>} />
                {/* The reporting Karthik Munnam asked for, read by the client
                    themselves and scoped to the pharmacies they may see. */}
                <Route path="/projects/:code/performance" element={<DriverRoutesOnly><ClientReports /></DriverRoutesOnly>} />
                <Route path="/projects/:code/send-list" element={<DriverRoutesOnly><ClientListUpload /></DriverRoutesOnly>} />
                {/* The contract manager resetting their own counters'
                    passwords. The server refuses anybody without the
                    capability and the page says so in words, which is better
                    than a redirect for somebody who might legitimately be
                    here -- a lead, a pharmacy account. A COURIER is not one
                    of those: they have nothing to be told, so the guard sends
                    them back to their run before the page loads. See
                    pages/uh/PortalLogins.tsx. */}
                <Route path="/projects/:code/pharmacy-logins" element={<DriverRoutesOnly><PortalLogins /></DriverRoutesOnly>} />
                {/* `mine` comes from the route rather than from a prop a
                    caller could get wrong: /my-deliveries asks the server for
                    /drivers/me, which takes the username off the session. */}
                <Route path="/projects/:code/my-deliveries" element={<BillingPartnerHome><DriverRecord mine /></BillingPartnerHome>} />
                <Route path="/projects/:code/drivers" element={<DriverRoutesOnly><Drivers /></DriverRoutesOnly>} />
                {/* Standing driver-to-pharmacy assignments. The server
                    refuses anybody who is not dispatch and the page says so,
                    which is the right answer for everybody except a courier:
                    a driver has no business on the roster screen at all and
                    is sent back to their run. Same pattern as
                    pharmacy-logins above. */}
                <Route path="/projects/:code/roster" element={<DriverRoutesOnly><Roster /></DriverRoutesOnly>} />
                <Route path="/projects/:code/drivers/:username" element={<DriverRoutesOnly><DriverRecord /></DriverRoutesOnly>} />
                <Route path="/projects/:code/reports" element={<DriverRoutesOnly><Reports /></DriverRoutesOnly>} />
                <Route path="/projects/:code/discrepancies" element={<BillingPartnerHome><Discrepancies /></BillingPartnerHome>} />
                {/* Guarded like the rest of the dispatch console: a courier
                    sent here would get a 403 and a blank. The page itself
                    also refuses a pharmacy in words, because a counter CAN
                    reach the app and should be told why not rather than
                    bounced. */}
                <Route path="/projects/:code/patient-replies" element={<DriverRoutesOnly><PatientReplies /></DriverRoutesOnly>} />
                {/* The outbound half, guarded the same way and for a
                    stronger reason: this one lists every patient number we
                    texted in a day. */}
                <Route path="/projects/:code/patient-texts" element={<DriverRoutesOnly><PatientTexts /></DriverRoutesOnly>} />
                <Route path="/projects/:code/invoices" element={<DriverRoutesOnly><Invoices /></DriverRoutesOnly>} />
                {/* NOT GUARDED, deliberately. This page checks the role itself and
                    answers "Not yours to see" with a sentence about somebody's
                    licence and background check. That is a better answer than
                    a redirect, and it is the only one of these screens that
                    gives it -- the rest render a dispatch console or hang on a
                    403, which is why they are guarded and this is not. */}
                <Route path="/projects/:code/applications" element={<Applications />} />
                <Route path="/projects/:code/sort" element={<BillingPartnerHome><SortPage /></BillingPartnerHome>} />
                <Route path="/projects/:code/orders" element={<DriverRoutesOnly><Orders /></DriverRoutesOnly>} />
                <Route path="/projects/:code/orders/:orderId/stop" element={<BillingPartnerHome><Stop /></BillingPartnerHome>} />
                <Route path="/projects/:code/orders/:orderId" element={<BillingPartnerHome><OrderDetail /></BillingPartnerHome>} />
                <Route path="/projects/:code/*" element={<DriverRoutesOnly><ProjectHome /></DriverRoutesOnly>} />
                <Route path="/devices" element={<Devices />} />
                {/* Every role, like /devices: a courier chooses whether their
                    phone buzzes for new work exactly as a dispatcher chooses
                    whether the desk does. The server decides WHICH switches
                    each role is offered -- see core/notify/prefs.ts. */}
                <Route path="/notifications" element={<Notifications />} />
                <Route path="/camera-check" element={<CameraCheck />} />
                <Route path="/users" element={<AdminOnly><Users /></AdminOnly>} />
                <Route path="/users/:username" element={<AdminOnly><UserDetail /></AdminOnly>} />
                <Route path="/audit" element={<AdminOnly><Audit /></AdminOnly>} />
                <Route path="/mail-queue" element={<AdminOnly><MailQueue /></AdminOnly>} />
                <Route path="*" element={<Navigate to="/" replace />} />
            </Route>
        </Routes>
        </NoticesProvider>
    );
}
