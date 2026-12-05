import { createContext, useContext, useEffect, useState } from "react";
import { CurrentSignInContext } from "../App.jsx";
import { AuthenticationManager } from "../libraries/Web-Legos/api/auth.ts";

const NONE = { text: false, images: false, events: false };
const EditPermissionsContext = createContext({ ...NONE, ready: false });

/**
 * Looks up once (per sign-in) whether the user may edit site text / images / events (wl-auth
 * permissions "siteText", "siteImages" and "events"; joed.dev SSO admins get all of them) and
 * shares it with every WL element below.
 *
 * `ready` turns true once Firebase has said who (if anyone) is signed in and their permissions have
 * been looked up, so an admin-only page (/admin/storefront, WL-40) can wait before sending a visitor
 * away instead of bouncing an admin whose sign-in is still loading.
 */
export function EditPermissionsProvider({ children }) {
  const { currentSignIn } = useContext(CurrentSignInContext);
  const { authenticationManager } = useContext(AuthenticationManager.Context);
  const [permissions, setPermissions] = useState(NONE);
  // undefined until Firebase reports the first auth state; then the user or null.
  const [authUser, setAuthUser] = useState(undefined);
  const [checkedUid, setCheckedUid] = useState(null);

  useEffect(() => {
    const auth = authenticationManager?.auth;
    if (!auth) {
      setAuthUser(null);
      return undefined;
    }
    return auth.onAuthStateChanged((u) => setAuthUser(u || null));
  }, [authenticationManager]);

  const user = currentSignIn || authUser || null;

  useEffect(() => {
    let cancelled = false;
    if (!user) {
      setPermissions(NONE);
      setCheckedUid(null);
      return;
    }
    // One wl-auth request; it resolves to {} if wl-auth can't be reached, so `ready` always settles.
    authenticationManager.getPermissions(user).then((json) => {
      if (cancelled) return;
      const has = (perm) => json.op === true || Boolean(json[perm]);
      setPermissions({ text: has("siteText"), images: has("siteImages"), events: has("events") });
      setCheckedUid(user.uid);
    });
    return () => {
      cancelled = true;
    };
  }, [user, authenticationManager]);

  const ready = authUser !== undefined && (!user || checkedUid === user.uid);
  return <EditPermissionsContext.Provider value={{ ...permissions, ready }}>{children}</EditPermissionsContext.Provider>;
}

/** @returns {{ text: boolean, images: boolean, events: boolean, ready: boolean }} */
export function useEditPermissions() {
  return useContext(EditPermissionsContext);
}
