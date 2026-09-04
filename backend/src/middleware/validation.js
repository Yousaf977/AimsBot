// Input validation middleware using express-validator
const { body, query, param, validationResult } = require('express-validator');

// Centralized validation error handler
function handleValidationErrors(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Validation failed',
      details: errors.array().map((e) => ({
        field: e.param,
        message: e.msg,
      })),
    });
  }
  next();
}

// Common field validators (reusable across endpoints)
const validators = {
  // Text fields
  text: (field, min = 1, max = 500) =>
    body(field)
      .trim()
      .isLength({ min, max })
      .withMessage(`${field} must be between ${min} and ${max} characters`),

  email: (field = 'email') =>
    body(field).isEmail().withMessage('Invalid email address'),

  phone: (field = 'phone') =>
    body(field)
      .matches(/^\+?[0-9]{10,}$/)
      .withMessage('Invalid phone number'),

  // Numbers
  integer: (field) =>
    body(field).isInt().withMessage(`${field} must be an integer`),

  positiveInt: (field) =>
    body(field)
      .isInt({ min: 1 })
      .withMessage(`${field} must be a positive integer`),

  // Selections
  enum: (field, allowedValues) =>
    body(field)
      .isIn(allowedValues)
      .withMessage(`${field} must be one of: ${allowedValues.join(', ')}`),

  // Office/City
  office: (field = 'city') =>
    param(field)
      .isIn(['Faisalabad', 'Lahore', 'Islamabad'])
      .withMessage('Invalid office'),

  // IDs (positive integers)
  id: (field = 'id') =>
    param(field).isInt({ min: 1 }).withMessage('Invalid ID'),

  // Pagination
  limit: () =>
    query('limit')
      .optional()
      .isInt({ min: 1, max: 500 })
      .withMessage('Limit must be between 1 and 500'),

  offset: () =>
    query('offset')
      .optional()
      .isInt({ min: 0 })
      .withMessage('Offset must be non-negative'),

  // Timestamps
  timestamp: (field) =>
    body(field).isInt().withMessage(`${field} must be a valid timestamp`),

  // JSON objects (basic validation)
  jsonObject: (field) =>
    body(field)
      .custom((value) => {
        if (typeof value === 'object' && value !== null) return true;
        throw new Error(`${field} must be a valid object`);
      }),
};

module.exports = {
  handleValidationErrors,
  validators,
  body,
  query,
  param,
};
