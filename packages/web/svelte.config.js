import adapter from "@sveltejs/adapter-node";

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
    //   ($lib/markdown already drops other schemes); blob: is the avatar
    //   uploader's preview of the picture being cropped.
    // - style-src-attr 'unsafe-inline': Svelte renders style={...} attributes
    //   (speaker colours, timeline positions). <style> elements still need
    //   'self' or SvelteKit's nonce.
    // The OAuth login is a plain link that redirects to Discord, not a form,
    // so form-action stays 'self'.
    csp: {
      mode: "auto",
      directives: {
        "default-src": ["self"],
        "script-src": ["self"],
        "style-src": ["self", "https://fonts.googleapis.com"],
        "style-src-attr": ["unsafe-inline"],
        "font-src": ["self", "https://fonts.gstatic.com"],
        "img-src": ["self", "https:", "blob:"],
        "connect-src": ["self"],
        "object-src": ["none"],
        "base-uri": ["self"],
        "form-action": ["self"],
        "frame-ancestors": ["none"],
      },
    },
  },
};

export default config;
