/* Billing-country lookup for digital checkout (checkout.html).
   Stripe's form "confirm" event carries no billingAddress, so on confirm we ask
   the form for its value (checkoutForm.getValue()), then fall back to the last
   "change" event value, then to actions.getSession().billingAddress.
   Returns an upper-case country code or null. Never throws: an unknown country
   fails open here, and the server (PythonAnywhere webhook) refuses non-US keys. */
(function (factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.DobiCheckoutCountry = api;
})(function () {
  function countryFrom(value) {
    try {
      if (!value || typeof value !== "object") return null;
      var b = value.billingAddress !== undefined ? value.billingAddress : value;
      var addr = b && typeof b === "object" && b.address && typeof b.address === "object" ? b.address : b;
      var c = addr && addr.country;
      if (typeof c !== "string") return null;
      c = c.trim().toUpperCase();
      return /^[A-Z]{2}$/.test(c) ? c : null;
    } catch (e) {
      return null;
    }
  }

  function settle(p) {
    return Promise.resolve(p).then(function (v) { return v; }, function () { return null; });
  }

  // src: { form, lastValue, loadActions } - all optional.
  function resolveBillingCountry(src) {
    src = src || {};
    var fromForm = null;
    try {
      if (src.form && typeof src.form.getValue === "function") fromForm = src.form.getValue();
    } catch (e) {
      fromForm = null;
    }
    return settle(fromForm).then(function (value) {
      var c = countryFrom(value);
      if (c) return c;
      c = countryFrom(src.lastValue);
      if (c) return c;
      if (typeof src.loadActions !== "function") return null;
      var loaded;
      try {
        loaded = src.loadActions();
      } catch (e) {
        return null;
      }
      return settle(loaded).then(function (res) {
        try {
          if (!res || res.type === "error" || !res.actions) return null;
          var session = res.actions.getSession();
          return countryFrom(session && session.billingAddress);
        } catch (e) {
          return null;
        }
      });
    });
  }

  // Fail open: blocks only when the list and the country are both known.
  function countryAllowed(country, allowed) {
    return !(allowed && allowed.length && country && allowed.indexOf(country) === -1);
  }

  // Ends a form "confirm" WITHOUT paying and hands the form back to the buyer.
  // The Pay button disables itself and locks the fields until the confirm
  // handler settles. stripe.js (dahlia, ui_mode "form") resets that state when
  // the handler's returned value (or promise) is this object: it sets the
  // confirm status to "failed", which clears the spinner and unlocks the
  // fields. Wallet (ECE) events also get their documented paymentFailed().
  function rejectConfirm(event) {
    try {
      if (event && typeof event.paymentFailed === "function") event.paymentFailed({ reason: "fail" });
    } catch (e) {
      /* ignore */
    }
    return { type: "checkout-form-confirm-result", status: "rejected" };
  }

  return {
    countryFrom: countryFrom,
    resolveBillingCountry: resolveBillingCountry,
    countryAllowed: countryAllowed,
    rejectConfirm: rejectConfirm
  };
});
