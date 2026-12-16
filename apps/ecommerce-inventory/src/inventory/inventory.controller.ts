import { Controller } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import type {
  ConfirmStockRequest,
  GetStockRequest,
  GetStockResponse,
  ReleaseStockRequest,
  Reservation,
  ReserveStockRequest,
} from '@ecommerce/contracts';
import { trackGrpcRequest } from '../metrics';
import { InventoryService } from './inventory.service';

@Controller()
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  @GrpcMethod('Inventory', 'GetStock')
  getStock(request: GetStockRequest): Promise<GetStockResponse> {
    return trackGrpcRequest('GetStock', () => this.inventoryService.getStock(request));
  }

  @GrpcMethod('Inventory', 'ReserveStock')
  reserveStock(request: ReserveStockRequest): Promise<Reservation> {
    return trackGrpcRequest('ReserveStock', () => this.inventoryService.reserveStock(request));
  }

  @GrpcMethod('Inventory', 'ConfirmStock')
  confirmStock(request: ConfirmStockRequest): Promise<Reservation> {
    return trackGrpcRequest('ConfirmStock', () => this.inventoryService.confirmStock(request));
  }

  @GrpcMethod('Inventory', 'ReleaseStock')
  releaseStock(request: ReleaseStockRequest): Promise<Reservation> {
    return trackGrpcRequest('ReleaseStock', () => this.inventoryService.releaseStock(request));
  }
}
