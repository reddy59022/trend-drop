import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { useAuth } from './AuthContext';
import api from '../services/api';
import { toast } from 'react-toastify';
import { convertAmount, currencies, defaultListingImage } from '../utils/helpers';
import { usePreferredCurrency } from '../utils/currencyStore';

// Cart item shape (local, source of truth for the UI):
// {
//   listingId: string,
//   title: string,
//   price: number,
//   currency: string,
//   quantity: number,
//   thumbnail: string,
//   available: number,   // max stock available
//   sellerId: string,    // optional
//   sellerName: string,  // optional
//   sellerCountry: string,
//   weight: number,
//   negotiatedPrice: number
// }

const CartContext = createContext();

export const useCart = () => useContext(CartContext);

// The API exposes two different things: `available` is a BOOLEAN flag (can it
// be bought?) and `quantity` is the stock count. Using the flag as the stock
// coerces to 1, which capped every rehydrated line at one unit and made the
// cart page compare `1 < true` ("Only true available").
const stockCap = (value) => (
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Infinity
);

// A line quantity is always a positive whole number. Legacy carts (and JSON
// round-trips through old clients) can hold strings, which made `i.quantity +
// added` concatenate ("2" + 1 = "21") and `0 + "3"` a string item count.
const lineQuantity = (value) => {
  const quantity = Math.floor(Number(value));
  return Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
};

const listingStock = (listing) => {
  if (listing.sold || listing.available === false) return 0;
  const quantity = Number(listing.quantity);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : Infinity;
};

// Map a server cart item (populated listing) into the local app cart shape
const toLocalItem = (serverItem) => {
  const listing = serverItem.listing || {};
  return {
    listingId: String(listing._id || serverItem.listing || serverItem._id),
    title: listing.title || 'Item',
    price: listing.price || 0,
    currency: listing.currency || 'USD',
    quantity: serverItem.quantity || 1,
    thumbnail: (listing.images && listing.images[0]) || defaultListingImage,
    available: listingStock(listing),
    sellerId: listing.seller?._id || listing.seller,
    // The bag groups lines into packages per shop, so it needs the shop's own
    // name — "Package 1 — Seller" told a shopper nothing.
    sellerName: listing.seller?.closetName || listing.seller?.name,
    sellerCountry: listing.shipsFrom || 'US',
    shipsFrom: listing.shipsFrom || 'US',
    freeShipping: !!listing.shipping?.freeShipping,
    weight: listing.weight,
    serverSynced: true,
  };
};

// The server cart intentionally stores only listing and quantity. Preserve
// accepted-offer metadata from the local item when rehydrating that cart so
// an offer-priced buy-now flow is not silently converted back to list price.
// Checkout still validates this metadata against the accepted offer server-side.
const preserveOfferPricing = (serverItem, localItem) => {
  if (!localItem || localItem.negotiatedPrice == null) return serverItem;
  return {
    ...serverItem,
    price: localItem.negotiatedPrice,
    negotiatedPrice: localItem.negotiatedPrice,
    ...(localItem.offerId ? { offerId: localItem.offerId } : {}),
  };
};

const mergeOfferPricing = (serverItems, localItems) => {
  const localByListing = new Map((localItems || []).map((item) => [item.listingId, item]));
  return serverItems.map((item) => preserveOfferPricing(item, localByListing.get(item.listingId)));
};

export const CartProvider = ({ children }) => {
  const { user } = useAuth();
  const isAuthed = Boolean(user);
  const lastSyncedUser = useRef(null);

  // Initialise cart from localStorage to survive page reloads (guest & logged-out)
  const [cart, setCart] = useState(() => {
    try {
      const stored = localStorage.getItem('cart');
      const parsed = stored ? JSON.parse(stored) : [];
      // Guard shape, not just parse errors: a stored non-array ('null', '5',
      // '{"a":1}' — extensions, partial writes, legacy data) would leave cart
      // state as a non-array and every prev.find/filter/map/[...prev] would
      // throw, crashing the whole app until storage is cleared manually.
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [synced, setSynced] = useState(false);
  // Latest cart for async work outside a state updater.
  const cartRef = useRef(cart);
  useEffect(() => { cartRef.current = cart; }, [cart]);

  // Persist cart changes back to localStorage (always keep a local fallback copy)
  useEffect(() => {
    try {
      localStorage.setItem('cart', JSON.stringify(cart));
    } catch { /* storage full / private mode */ }
  }, [cart]);

  // ===== Server sync helpers =====
  const fetchServerCart = useCallback(async () => {
    const res = await api.get('/cart');
    const items = (res.data.cart?.items || []).filter(i => i.listing).map(toLocalItem);
    return items;
  }, []);

  const syncCartFromServer = useCallback(async () => {
    if (!isAuthed) {
      setSynced(false);
      return;
    }
    try {
      const serverItems = await fetchServerCart();
      // Merge: server wins, but preserve local-only negotiated metadata. The
      // pure state change happens first; the network side effects happen AFTER
      // it, outside the updater. Running them inside setCart's updater fired
      // the POSTs twice under StrictMode (updaters double-invoke) and could
      // re-fire them from a discarded concurrent render.
      const prev = cartRef.current || [];
      const pricedServerItems = mergeOfferPricing(serverItems, prev);
      const serverMap = new Map(pricedServerItems.map(i => [i.listingId, i]));
      const localOnly = prev.filter(item => !serverMap.has(item.listingId));
      const merged = [...pricedServerItems, ...localOnly];

      setCart(merged);
      cartRef.current = merged;
      setSynced(true);

      // Push local-only items up to the server (in background). A listing
      // deleted or taken down since the cart was stored answers 404/410
      // forever, so the item is dropped instead of being re-posted on every
      // page load — and repeated at checkout, where it would fail the order.
      for (const item of localOnly) {
        api.post('/cart/items', { listingId: item.listingId, quantity: item.quantity })
          .catch((error) => {
            const status = error?.response?.status;
            // A line the server no longer accepts (deleted, sold out,
            // unavailable) answers 4xx forever. Auth problems (401/403) must
            // never discard the shopper's cart.
            const rejectedLine = status >= 400 && status < 500 && status !== 401 && status !== 403;
            if (!rejectedLine) return;
            setCart(current => current.filter(entry => entry.listingId !== item.listingId));
            // A cart can hold several dead items and this sync can run more
            // than once; one toastId keeps it to a single notice.
            toast.error('An item in your cart is no longer available and was removed.', {
              toastId: 'cart-item-unavailable',
            });
          });
      }
    } catch {
      // Server unavailable — keep local cart and mark unsynced
      setSynced(false);
    }
  }, [isAuthed, fetchServerCart]);

  // Sync when auth state changes (login / logout / user object loads)
  useEffect(() => {
    const userId = user?._id || user?.id || 'guest';
    if (lastSyncedUser.current === userId) return;
    lastSyncedUser.current = userId;
    if (isAuthed) {
      syncCartFromServer();
    } else {
      // On logout keep the local guest cart as-is
      setSynced(false);
    }
  }, [isAuthed, user, syncCartFromServer]);

  // Add an item or increase quantity if it already exists
  const addToCart = (item) => {
    if (!item?.listingId) return;

    // A cart line is whole units. A computed quantity (2.5) used to be stored
    // verbatim, creating a line the server cannot fulfil at checkout.
    const qtyToAdd = Math.max(1, Math.floor(Number(item.quantity) || 1));
    // Compute the next cart OUTSIDE the updater and run the network side
    // effect after it. React.StrictMode double-invokes updaters in
    // development, so posting from inside one sent the same quantity twice —
    // and a discarded concurrent render could re-fire it in production.
    const prev = cartRef.current || [];
    const existing = prev.find((i) => i.listingId === item.listingId);
    const next = existing
      ? prev.map((i) =>
          i.listingId === item.listingId
            ? { ...i, quantity: Math.min(stockCap(i.available), lineQuantity(i.quantity) + qtyToAdd) }
            : i
        )
      : [...prev, { ...item, quantity: Math.min(qtyToAdd, stockCap(item.available)) }];
    setCart(next);
    cartRef.current = next;

    // The server treats POST /cart/items quantity as the canonical total,
    // not an increment. Send the resulting quantity so local and server
    // carts cannot silently diverge when an existing item is increased.
    if (isAuthed) {
      const resultingItem = next.find((entry) => entry.listingId === item.listingId);
      api.post('/cart/items', { listingId: item.listingId, quantity: resultingItem.quantity })
        .then(async () => {
          // Re-pull the canonical cart so quantities stay correct
          try {
            const serverItems = await fetchServerCart();
            setCart(current => mergeOfferPricing(serverItems, [...current, ...next]));
          } catch { /* ignore */ }
        })
        .catch(err => {
          toast.error(err.response?.data?.message || 'Could not add item to cart');
          // Roll back to server state
          syncCartFromServer();
        });
    }
  };

  // Remove an item completely from the cart. cartRef is updated in the same
  // tick: a setState updater alone leaves the ref holding the removed line, so
  // an addToCart called right after ("remove and add") rebuilt the cart from
  // the stale snapshot and resurrected it.
  const removeFromCart = (listingId) => {
    const next = (cartRef.current || []).filter((i) => i.listingId !== listingId);
    cartRef.current = next;
    setCart(next);
    if (isAuthed) {
      api.delete(`/cart/items/${listingId}`).catch(() => {
        // A failed delete used to re-sync silently, so the removed line simply
        // reappeared with no explanation — the tap looked ignored.
        toast.error('Could not remove that item from your bag. Please try again.', {
          toastId: 'cart-remove-failed',
        });
        syncCartFromServer();
      });
    }
  };

  // Update the quantity of a specific cart entry, never past the real stock
  const updateQuantity = (listingId, quantity) => {
    const current = cart.find((i) => i.listingId === listingId);
    const qty = Math.max(1, Math.min(Math.floor(Number(quantity)) || 1, stockCap(current?.available)));
    const next = (cartRef.current || []).map((i) => (i.listingId === listingId ? { ...i, quantity: qty } : i));
    cartRef.current = next;
    setCart(next);
    if (isAuthed) {
      api.post('/cart/items', { listingId, quantity: qty }).catch(() => syncCartFromServer());
    }
  };

  // Empty the entire cart (local) + remove each server item
  const clearCart = () => {
    // Snapshot the removed lines BEFORE the state change and fire the DELETEs
    // afterwards, outside the updater: React.StrictMode double-invokes
    // updaters in development, so a DELETE issued from inside one ran twice per
    // line — and a discarded concurrent render could re-fire it in production.
    const itemsToRemove = cartRef.current || [];
    setCart([]);
    cartRef.current = [];
    if (isAuthed && itemsToRemove.length > 0) {
      // No bulk DELETE endpoint — remove each item individually
      itemsToRemove.forEach((item) => {
        api.delete(`/cart/items/${item.listingId}`).catch(() => {});
      });
    }
  };

  // Explicit refresh from the server (used after checkout / promotions)
  const refreshCart = useCallback(async () => {
    if (isAuthed) {
      try {
        const serverItems = await fetchServerCart();
        setCart(current => mergeOfferPricing(serverItems, current));
        setSynced(true);
      } catch {
        setSynced(false);
      }
    }
  }, [isAuthed, fetchServerCart]);

  // Compute the total amount for the current cart in the user's preferred
  // currency. Item prices are denominated per item currency (a bag can mix
  // currencies), so each line is converted BEFORE summing.
  const preferredCurrency = usePreferredCurrency();
  const rawTotal = cart.reduce(
    (sum, i) => sum + convertAmount((i.price || 0) * lineQuantity(i.quantity), i.currency || 'USD', preferredCurrency),
    0
  );
  // Each line is already rounded to the display currency; summing the rounded
  // lines still accumulates binary float noise (0.1 + 0.2 = 0.30000000000000004),
  // which leaked into totals and assertions on them. Round the sum once more
  // onto the same currency grid.
  const totalDecimals = currencies[preferredCurrency]?.decimals ?? 2;
  const totalFactor = Math.pow(10, totalDecimals);
  const totalAmount = Math.round(rawTotal * totalFactor) / totalFactor;
  const itemCount = cart.reduce((sum, i) => sum + lineQuantity(i.quantity), 0);

  return (
    <CartContext.Provider
      value={{
        cart,
        addToCart,
        removeFromCart,
        updateQuantity,
        clearCart,
        refreshCart,
        totalAmount,
        itemCount,
        synced,
      }}
    >
      {children}
    </CartContext.Provider>
  );
};