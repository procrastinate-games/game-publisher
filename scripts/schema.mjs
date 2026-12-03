// SemVer 2.0.0: numeric core/prerelease identifiers cannot have leading zeroes.
export function isValidVersion(value) {
  return typeof value === 'string' && value === value.trim() && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/.test(value);
}
export function isValidCommit(value) {
  return typeof value === 'string' && value.length === 40 && /^[0-9a-f]+$/i.test(value);
}
export function validateCloudSaveKeys(keys) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 20) {
    throw new Error('Invalid cloudSaveKeys (expected array of 1-20 strings)');
  }
  for (const key of keys) {
    if (typeof key !== 'string' || key.length < 1 || key.length > 128) {
      throw new Error('Invalid cloudSaveKeys entry (expected string of 1-128 characters)');
    }
    const prefix = key.endsWith('*') ? key.slice(0, -1) : key;
    if (!prefix || prefix.includes('*')) {
      throw new Error('Invalid cloudSaveKeys entry (* is only allowed once at the end of a non-empty prefix)');
    }
  }
}

export function validateManifest(game, expectedSlug) {
  if (!game || typeof game !== 'object' || Array.isArray(game)) throw new Error('game.json must be an object');
  if (game.schemaVersion !== 1) throw new Error('Unsupported schemaVersion');
  if (game.version !== undefined && !isValidVersion(game.version)) throw new Error('Invalid version (expected SemVer)');
  if (game.commit !== undefined && !isValidCommit(game.commit)) throw new Error('Invalid commit (expected 40 hex characters)');
  if (!['draft', 'published', 'hidden'].includes(game.status)) throw new Error('Invalid status');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(game.slug ?? '') || game.slug.length > 60) throw new Error('Invalid slug (maximum 60 characters)');
  // A template-derived repository starts with the template placeholder and is never deployed.
  if (expectedSlug && game.status !== 'draft' && game.slug !== expectedSlug) throw new Error('slug must equal the repository name');
  for (const key of ['title', 'shortDescription', 'description', 'primaryCategory', 'languages', 'saveNote', 'coverAlt']) {
    if (typeof game[key] !== 'string' || !game[key].trim() || game[key].length > 10000) throw new Error(`Invalid ${key}`);
  }
  for (const key of ['categories', 'controls']) {
    if (!Array.isArray(game[key]) || !game[key].length || game[key].some(s => typeof s !== 'string' || !s.trim())) throw new Error(`Invalid ${key}`);
  }
  if (!game.categories.includes(game.primaryCategory)) throw new Error('primaryCategory must be in categories');
  if (game.supportedDevices !== undefined && (!Array.isArray(game.supportedDevices) || !game.supportedDevices.length || new Set(game.supportedDevices).size !== game.supportedDevices.length || game.supportedDevices.some(device => !['desktop', 'mobile'].includes(device)))) throw new Error('Invalid supportedDevices');
  if (!['2D', '3D'].includes(game.dimension)) throw new Error('Invalid dimension');
  if (!['lime', 'coral', 'purple'].includes(game.accent)) throw new Error('Invalid accent');
  for (const key of ['featured', 'showSource', 'useCustomDomain', 'cloudSaves']) {
    if (game[key] !== undefined && typeof game[key] !== 'boolean') throw new Error(`Invalid ${key}`);
  }
  if (game.cloudSaveKeys !== undefined) validateCloudSaveKeys(game.cloudSaveKeys);
  if (game.startQuery !== undefined && (typeof game.startQuery !== 'string' || (game.startQuery !== '' && !/^\?[^#\s]*$/.test(game.startQuery)))) throw new Error('startQuery must be empty or a query beginning with ?');
  return game;
}
