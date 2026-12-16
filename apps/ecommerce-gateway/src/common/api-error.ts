import { HttpException } from '@nestjs/common';

/**
 * HTTP error whose JSON body is exactly `{ error, message }`.
 * The global exception filter passes this body through unchanged.
 */
export class ApiError extends HttpException {
  constructor(status: number, error: string, message: string) {
    super({ error, message }, status);
  }
}
