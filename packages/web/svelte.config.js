import adapter from "@sveltejs/adapter-node";

// The inline <style> Paddle.js v2 adds when it opens the overlay. If a new
// Paddle.js changes it, the browser console names the new hash.
const PADDLE_INLINE_STYLE = "sha256-DZJGI9GW1KarnkjWFGQEtAWrfY4TQZwE9gIsAtq6sTk=";

/** @type {import('@sveltejs/kit').Config} */
const config = {
  kit: {
    adapter: adapter(),
    // Content-Security-Policy sent with every page. "auto" uses a per-request
    // nonce on server-rendered pages (hashes if any page is prerendered), so
    // SvelteKit's own inline hydration script runs and no other inline script
    // can. Allow only the origins the app really loads:
    // - Google Fonts: the stylesheet in app.html and the font files it names.
    // - img-src https: rendered markdown may show remote https images
    //   ($lib/markdown shows the alt text of any other image); blob: is the avatar
    //   uploader's preview of the picture being cropped.
    // - style-src-attr 'unsafe-inline': Svelte renders style={...} attributes
    //   (speaker colours, timeline positions). <style> elements still need
    //   'self' or SvelteKit's nonce.
    // form-action 'self' covers every redirect after a form submission, so
    // nothing a form can reach may redirect to Discord: pages that need a
    // login redirect to Libby's own /auth/login page, and only plain links go
    // to /auth/discord, which redirects to Discord's OAuth screen.
    // Billing: Paddle.js opens Paddle's checkout overlay on Libby's own page.
    // It loads from cdn.paddle.com, pulls its stylesheet from the CDN of its
    // environment (sandbox-cdn.paddle.com in the sandbox) along with one
    // inline <style> (PADDLE_INLINE_STYLE, its hash), and frames the checkout
    // from buy.paddle.com (sandbox-buy.paddle.com). Paddle's customer portal
    // is reached by a plain link, so form-action stays 'self'. Live Paddle.js
    // also tries public.profitwell.com (Paddle Retain analytics); it stays
    // blocked, and checkout works without it.
    csp: {
      mode: "auto",
      directives: {
        "default-src": ["self"],
        "script-src": ["self", "https://cdn.paddle.com"],
        "style-src": [
          "self",
          "https://fonts.googleapis.com",
          "https://cdn.paddle.com",
          "https://sandbox-cdn.paddle.com",
          PADDLE_INLINE_STYLE,
        ],
        "style-src-attr": ["unsafe-inline"],
        "font-src": ["self", "https://fonts.gstatic.com"],
        "img-src": ["self", "https:", "blob:"],
        "connect-src": ["self"],
        "object-src": ["none"],
        "base-uri": ["self"],
        "frame-src": ["https://buy.paddle.com", "https://sandbox-buy.paddle.com"],
        "form-action": ["self"],
        "frame-ancestors": ["none"],
      },
    },
  },
};

export default config;
