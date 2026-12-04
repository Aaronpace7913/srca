// Expose browser-safe Google Maps configuration only when both required values are present.
const apiKey = process.env.GOOGLE_MAPS_API_KEY?.trim();
const mapId = process.env.GOOGLE_MAPS_MAP_ID?.trim();

// Maps JavaScript API uses a browser key. Restrict it to the site's HTTP referrers in Google Cloud.
module.exports = apiKey && mapId ? { apiKey, mapId } : null;
