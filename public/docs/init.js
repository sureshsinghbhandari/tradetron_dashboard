/* Swagger UI for the dashboard's local API. Everything is served by the dashboard itself. */

// With sign-in on there is no dashboard page at "/" (each person has /u/<username>/), so the way
// back only makes sense on a person's own docs page.
fetch('../api/status')
  .then((r) => r.json())
  .then((s) => {
    if (s.signIn && !location.pathname.startsWith('/u/')) document.querySelector('.docs-bar .back')?.remove();
  })
  .catch(() => {});

window.ui = SwaggerUIBundle({
  url: '../api/openapi.json',
  dom_id: '#swagger-ui',
  presets: [SwaggerUIBundle.presets.apis],
  layout: 'BaseLayout',
  deepLinking: true,
  docExpansion: 'list',
  defaultModelsExpandDepth: 0,
  displayRequestDuration: true,
  tryItOutEnabled: false,
  filter: true,
  // no online validator: the spec never leaves this PC
  validatorUrl: null,
});
