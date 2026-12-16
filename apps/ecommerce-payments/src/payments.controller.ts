import { Controller } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import type { CreatePaymentRequest, GetPaymentRequest, Payment } from '@ecommerce/contracts';
import { observeGrpcCall } from './metrics';
import { PaymentsService } from './payments.service';

@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @GrpcMethod('Payments', 'CreatePayment')
  createPayment(request: CreatePaymentRequest): Promise<Payment> {
    return observeGrpcCall('CreatePayment', () => this.payments.createPayment(request));
  }

  @GrpcMethod('Payments', 'GetPayment')
  getPayment(request: GetPaymentRequest): Promise<Payment> {
    return observeGrpcCall('GetPayment', () => this.payments.getPayment(request));
  }
}
