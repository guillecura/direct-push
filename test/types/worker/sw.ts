// A service worker written in TypeScript, as an app would write it: what it hands direct-push/sw has to fit the
// shapes the helper is written against, with the WebWorker library's own types.
import {
  onNotificationClick,
  onPush,
  onSubscriptionChange,
  type NotificationEventLike,
  type PushEventLike,
  type SubscriptionChangeEventLike,
  type SubscriptionLike,
  type WorkerScope,
} from "../../../src/sw.ts";

declare const self: ServiceWorkerGlobalScope;

self.addEventListener("push", (event) => {
  void onPush(event, { defaultTitle: "Example", icon: "/icon-192.png", badge: "/badge-72.png" });
});

self.addEventListener("notificationclick", (event) => {
  void onNotificationClick(event, {
    url: (data, action) => (action === "open-settings" ? "/settings" : typeof data.url === "string" ? data.url : null),
  });
});

self.addEventListener("pushsubscriptionchange", (event) => {
  void onSubscriptionChange(event, {
    vapidPublicKey: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    save: (device, previousEndpoint) =>
      fetch("/push/devices", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...device, previousEndpoint }) }),
  });
});

// The real objects, one by one, as the helper reads them.
export const fits = (
  push: PushEvent,
  click: NotificationEvent,
  change: PushSubscriptionChangeEvent,
  subscription: PushSubscription,
  scope: ServiceWorkerGlobalScope,
): [PushEventLike, NotificationEventLike, SubscriptionChangeEventLike, SubscriptionLike, WorkerScope] => [
  push,
  click,
  change,
  subscription,
  scope,
];
