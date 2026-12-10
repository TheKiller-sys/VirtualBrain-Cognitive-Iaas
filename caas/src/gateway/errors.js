// caas/src/gateway/errors.js
// Error tipado con código HTTP. Todo el gateway lanza ApiError.
export class ApiError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static badRequest(msg = 'Petición inválida', details = null) {
    return new ApiError(400, 'bad_request', msg, details);
  }
  static unauthorized(msg = 'No autenticado') {
    return new ApiError(401, 'unauthorized', msg);
  }
  static forbidden(msg = 'Sin permiso', details = null) {
    return new ApiError(403, 'forbidden', msg, details);
  }
  static notFound(msg = 'No encontrado') {
    return new ApiError(404, 'not_found', msg);
  }
  static paymentRequired(msg = 'Cuota agotada') {
    return new ApiError(402, 'quota_exceeded', msg);
  }
  static conflict(msg = 'Conflicto') {
    return new ApiError(409, 'conflict', msg);
  }
  static tooMany(msg = 'Rate limit excedido') {
    return new ApiError(429, 'rate_limited', msg);
  }
  static internal(msg = 'Error interno') {
    return new ApiError(500, 'internal_error', msg);
  }
}

export default ApiError;
