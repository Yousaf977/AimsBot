// Pagination helper for list endpoints
// Prevents memory explosion when datasets grow large
// Returns paginated results + total count for frontend pagination UI

function getPaginationParams(req) {
  let limit = parseInt(req.query.limit || '50');
  let offset = parseInt(req.query.offset || '0');

  // Enforce bounds
  limit = Math.max(1, Math.min(limit, 500)); // 1-500 items per page
  offset = Math.max(0, offset);

  return { limit, offset };
}

// Paginate array in memory (for results already fetched)
function paginateArray(items, limit, offset) {
  const total = items.length;
  const paginated = items.slice(offset, offset + limit);
  const hasMore = offset + limit < total;

  return {
    items: paginated,
    limit,
    offset,
    total,
    hasMore,
    nextOffset: hasMore ? offset + limit : null,
  };
}

// Return paginated response format (consistent across all endpoints)
function paginatedResponse(items, limit, offset, total) {
  return {
    data: items,
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + limit < total,
      nextOffset: offset + limit < total ? offset + limit : null,
    },
  };
}

module.exports = {
  getPaginationParams,
  paginateArray,
  paginatedResponse,
};
