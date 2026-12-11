/* Swagger UI for the dashboard's local API. Everything is served by the dashboard itself. */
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
