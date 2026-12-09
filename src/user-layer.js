/**
 * The shared user layer inside a Dream run.
 *
 * A run works on a copy of the project notes. With `userMemory: 'global'` that
 * copy also holds the user-layer notes, named `user-layer--<file>`, so Dream
 * can read and cite them. Dream never changes them: the user edits shared
 * notes by hand, and a correction Dream finds goes into a project note.
 */

/** File-name prefix of a user-layer note inside the shadow copy. */
export const USER_LAYER_PREFIX = 'user-layer--';

export function isUserLayerFile(file) {
  return typeof file === 'string' && file.startsWith(USER_LAYER_PREFIX);
}

/** The note's name in the user store. */
export function userLayerNote(file) {
  return isUserLayerFile(file) ? file.slice(USER_LAYER_PREFIX.length) : file;
}

/**
 * The live project store, but a `user-layer--` name reads the user store.
 * Everything else, including writes, goes to the project store untouched.
 */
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
