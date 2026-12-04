const axios = require('axios');
const MediaBrowserAdapter = require('./mediaBrowserAdapter');
const {
  bestItemMatchesByPath,
  REQUEST_TIMEOUT_MS,
  isServerUnavailableError,
  describeHttpError,
  MediaServerUnavailableError,
} = require('./baseAdapter');
const { libraryTypeOf, nfoSaverOf, onlineFetchersOf, needsServerDefaults } = require('./libraryOptions');
const logger = require('../../../logger');

// Jellyfin/Emby report playback position in ticks (100ns units).
const TICKS_PER_MS = 10000;
const WATCH_STATE_PAGE_SIZE = 1000;

class EmbyAdapter extends MediaBrowserAdapter {
  constructor(config) {
    super(config, {
      serverType: 'emby',
      url: config.embyUrl,
      apiKey: config.embyApiKey,
      userId: config.embyUserId,
      allUsers: config.embyWatchStatusAllUsers,
      videoLibraryIds: config.embyVideoLibraryIds,
    });
  }

  _headers() { return { 'X-Emby-Token': this.apiKey }; }

  // List responses trim UserData (LastPlayedDate dropped, PlayCount zeroed)
  // unless the UserData* fields are requested explicitly.
  _watchStateFields() { return 'Path,UserDataLastPlayedDate,UserDataPlayCount'; }

  async createPlaylist(name, itemIds, opts = {}) {
    // Emby differs from Jellyfin: it expects query params with Ids as a
    // comma-delimited string, not a JSON body with an array. Sending a JSON
    // body shape (what Jellyfin accepts) yields a 500 from Emby.
    //
    // Visibility is set at creation, not via a follow-up call: the
    // Make{Public,Private} and /Items/Access endpoints need a user session and
    // fail (500) under a server API key. So: with a UserId the playlist is
    // owner-only (private); without one it's server-global, visible to all
    // users.
    const params = {
      Name: name,
      Ids: itemIds.join(','),
      MediaType: opts.mediaType === 'audio' ? 'Audio' : 'Video',
    };
    if (!opts.public) {
      params.UserId = this.userId;
    }
    const res = await axios.post(`${this.url}/Playlists`, null, {
      headers: this._headers(),
      params,
      timeout: REQUEST_TIMEOUT_MS,
    });
    return { id: res.data?.Id };
  }

  // Every video item's path, paged, so moved files resolve to the item at
  // their new path rather than a stale one with the same file name. With a
  // scope, only the libraries that hold Youtarr's folders are listed.
  async resolveItemMatchesByPaths(filepaths, { libraryIds = null } = {}) {
    const items = [];
    try {
      const parents = libraryIds ? [...libraryIds] : [undefined];
      for (const parentId of parents) {
        for (let startIndex = 0; ; startIndex += WATCH_STATE_PAGE_SIZE) {
          const params = {
            userId: this.userId,
            parentId,
            includeItemTypes: 'Video,Movie,Episode',
            recursive: true,
            fields: 'Path',
            sortBy: 'SortName',
            startIndex,
            limit: WATCH_STATE_PAGE_SIZE,
          };
          const res = await axios.get(`${this.url}/Items`, { headers: this._headers(), params, timeout: REQUEST_TIMEOUT_MS });
          const page = res.data?.Items || [];
          for (const item of page) items.push({ id: item.Id, path: item.Path });
          if (page.length !== WATCH_STATE_PAGE_SIZE) break;
        }
      }
    } catch (err) {
      if (isServerUnavailableError(err)) throw new MediaServerUnavailableError(describeHttpError(err));
      throw err;
    }
    return bestItemMatchesByPath(items, filepaths);
  }

  async listLibraries() {
    const options = { headers: this._headers(), timeout: REQUEST_TIMEOUT_MS };
    // The current API lists libraries at /Query; plain /Library/VirtualFolders is only in an old spec.
    const res = await axios.get(`${this.url}/Library/VirtualFolders/Query`, options);
    const folders = Array.isArray(res.data?.Items) ? res.data.Items : [];
    let serverMetadataOptions = null;
    if (needsServerDefaults(folders)) {
      try {
        const config = await axios.get(`${this.url}/System/Configuration`, options);
        serverMetadataOptions = config.data?.MetadataOptions || null;
      } catch (err) {
        logger.debug({ ...describeHttpError(err) }, 'emby: could not read the server metadata defaults');
      }
    }
    return folders.map((folder) => {
      const type = libraryTypeOf(folder.CollectionType);
      return {
        id: String(folder.ItemId),
        name: folder.Name || String(folder.ItemId),
        type,
        locations: (folder.Locations || []).filter(Boolean),
        nfoSaver: nfoSaverOf(folder.LibraryOptions, type, serverMetadataOptions),
        onlineFetchers: onlineFetchersOf(folder.LibraryOptions, type),
      };
    });
  }

  async sampleItemPaths(library, limit) {
    try {
      const res = await axios.get(`${this.url}/Items`, {
        headers: this._headers(),
        params: {
          userId: this.userId,
          parentId: library.id,
          includeItemTypes: 'Video,Movie,Episode,Audio',
          recursive: true,
          fields: 'Path',
          limit,
        },
        timeout: REQUEST_TIMEOUT_MS,
      });
      return (res.data?.Items || []).map((item) => item.Path).filter(Boolean).slice(0, limit);
    } catch (err) {
      logger.debug({ ...describeHttpError(err), libraryId: library.id }, 'emby: could not sample a library');
      return [];
    }
  }

  async getWatchState(itemId, serverUserId) {
    const userId = serverUserId || this.userId;
    try {
      const res = await axios.get(`${this.url}/Users/${userId}/Items/${itemId}`, { headers: this._headers(), timeout: REQUEST_TIMEOUT_MS });
      return res.data ? this._itemWatchState(res.data, String(userId)) : null;
    } catch (err) {
      logger.debug({ ...describeHttpError(err), itemId }, 'emby: could not read an item\'s watch state before a push');
      return null;
    }
  }

  async setWatchState(itemId, serverUserId, { played, positionMs }) {
    const userId = serverUserId || this.userId;
    const options = { headers: this._headers(), timeout: REQUEST_TIMEOUT_MS };
    if (played) {
      await axios.post(`${this.url}/Users/${userId}/PlayedItems/${itemId}`, null, options);
      return;
    }
    await axios.post(
      `${this.url}/Users/${userId}/Items/${itemId}/UserData`,
      { PlaybackPositionTicks: Math.round((positionMs || 0) * TICKS_PER_MS), Played: false },
      options
    );
  }
}

module.exports = EmbyAdapter;
