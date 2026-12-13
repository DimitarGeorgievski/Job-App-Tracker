import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { RateLimitExceededException } from 'src/evaluator/evaluator.service';
import { PinoLogger } from 'nestjs-pino';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: PinoLogger) {
    this.logger.setContext(GlobalExceptionFilter.name);
  }

  catch(exception: Error, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<FastifyReply>();
    const request = http.getRequest<FastifyRequest>();
    const InternalServerErrorCode = 500;
    if (response.sent) return;
    const requestId = request.id;
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status >= InternalServerErrorCode) {
        this.logger.error(
          {
            err: exception,
            requestId,
            status,
            method: request.method,
            url: request.url,
          },
          'HTTP server exception',
        );
      }
      if (status === 429 && exception instanceof RateLimitExceededException) {
        const { limit, remaining, resetAt } = exception.rateLimitInfo;

        response.header('X-RateLimit-Limit', String(limit));
        response.header('X-RateLimit-Remaining', String(remaining));
        response.header('X-RateLimit-Reset', String(resetAt));

        const retryAfter = Math.max(1, resetAt - Math.floor(Date.now() / 1000));

        response.header('Retry-After', String(retryAfter));
      }
      response.status(status).send(exception.getResponse());
      return;
    }
    this.logger.error(
      {
        err: exception,
        requestId: request.id,
        method: request.method,
        url: request.url,
      },
      'Unhandled exception',
    );

    response.status(HttpStatus.INTERNAL_SERVER_ERROR).send({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
    });
  }
}
