// A page, as an app would write it: direct-push/web with the DOM library and nothing from Node.
import {
  RegisterError,
  SubscribeError,
  current,
  permission,
  register,
  stale,
  subscribe,
  unregister,
  unsubscribe,
  type Permission,
  type WebDevice,
} from "../../../src/web.ts";

const vapidPublicKey = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const headers = { authorization: "Bearer token" };

export async function onLoad(): Promise<Permission> {
  const gone = await stale();
  if (gone) await unregister("/push/devices", gone, { headers });
  const device: WebDevice | null = await current({ vapidPublicKey });
  if (device) await register("/push/devices", device, { headers, locale: navigator.language });
  return permission();
}

document.querySelector("button")?.addEventListener("click", async () => {
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const device = await subscribe({ vapidPublicKey, ...(registration ? { registration } : { serviceWorker: { url: "/sw.js", type: "module" } }) });
    await register(new URL("/push/devices", location.href), device, { headers, credentials: "include" });
  } catch (error) {
    if (error instanceof SubscribeError && error.reason === "home-screen") alert("Add this site to your Home Screen first.");
    else if (error instanceof RegisterError && error.status === 401) location.assign("/login");
    else throw error;
  }
});

export async function signOut(): Promise<void> {
  const device = await unsubscribe();
  if (device) await unregister("/push/devices", device, { headers });
}
