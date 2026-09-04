// Simple in-memory query result cache with TTL (time-to-live)
// Reduces redundant database queries on frequently-polled endpoints
// Cache invalidates automatically after TTL expires or when data changes

const caches = new Map(); // key -> { data, expiresAt }

// Patterns that invalidate related caches on mutations
const invalidationPatterns = {
  'message': ['unread'], // New message invalidates unread counts
  'conversation': ['unread', 'conversations'], // Conversation change invalidates unread + list
  'lead': ['leads', 'interviews'], // Lead change invalidates leads + interviews lists
};

// Create or get a cache for a specific query
function getCache(cacheKey, ttlMs = 5000) {
  return {
    // Get cached result if still valid
    get: () => {
      const entry = caches.get(cacheKey);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        caches.delete(cacheKey);
        return null;
      }
      return entry.data;
    },

    // Store result in cache
    set: (data) => {
      caches.set(cacheKey, {
        data,
        expiresAt: Date.now() + ttlMs,
      });
    },

    // Invalidate cache immediately
    invalidate: () => {
      caches.delete(cacheKey);
    },
  };
}

// Invalidate all caches matching a pattern (e.g., 'unread' clears all 'unread:*' keys)
function invalidatePattern(pattern) {
  for (const key of caches.keys()) {
    if (key.startsWith(pattern)) {
      caches.delete(key);
    }
  }
}

// Clear all caches (useful on bulk operations or tests)
function clearAllCaches() {
  caches.clear();
}

// Get cache size for monitoring
function getCacheStats() {
  return {
    numCaches: caches.size,
    entries: Array.from(caches.entries()).map(([key, value]) => ({
      key,
      expiresIn: Math.max(0, value.expiresAt - Date.now()),
    })),
  };
}

module.exports = {
  getCache,
  invalidatePattern,
  clearAllCaches,
  getCacheStats,
};
