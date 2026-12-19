// The shared user layer inside a Dream run.

export const USER_LAYER_PREFIX = 'user-layer--';

export function isUserLayerFile(file) {
  return typeof file === 'string' && file.toLowerCase().startsWith(USER_LAYER_PREFIX);
}

export function userLayerNote(file) {
  return isUserLayerFile(file) ? file.slice(USER_LAYER_PREFIX.length) : file;
}

export function withUserLayer(store, userStore) {
  if (!store || !userStore) return store;
  const readEntry = async (file, scope) => (isUserLayerFile(file)
    ? { ...await userStore.readEntry(userLayerNote(file), scope), file }
    : store.readEntry(file, scope));
  const entryBodyHash = async (file, scope) => (isUserLayerFile(file)
    ? userStore.entryBodyHash(userLayerNote(file), scope)
    : store.entryBodyHash(file, scope));
  // Every other member runs on the real store, so its write queue, caches and
  // transaction identity stay one (a prototype copy would fork them).
  return new Proxy(store, {
    get(target, key) {
      if (key === 'readEntry') return readEntry;
      if (key === 'entryBodyHash') return entryBodyHash;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
