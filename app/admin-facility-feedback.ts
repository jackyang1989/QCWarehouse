import { localizeErrorCode } from "../packages/core/i18n/messages";
import type { Locale } from "./admin-staff-desk";

export type FacilityText = [zh:string,en:string];

export const deviceModes = [["manual_first_approval","首次人工批准","Manual approval on first use"],["preregistered_only","仅预登记","Preregistration only"],["controlled_self_register","受控自主申请","Controlled self-registration"]];

export function facilityReadError(l:Locale,denied:boolean) {
  return denied
    ? l("无法访问这条记录。请核对员工登录状态、岗位权限及仓库范围。","Record unavailable. Check your staff sign-in, role and assigned warehouses.")
    : l("无法核实最新数据，请检查连接后重新读取。","Unable to verify the latest data. Check your connection and reload.");
}

// Facility-specific meanings only. In particular, the shared WAREHOUSE_SCOPE_DENIED
// message describes printers, which need not be involved in a site or skill change.
const failures: Record<string, FacilityText> = {
  WAREHOUSE_SCOPE_DENIED:["操作超出授权范围。请核对仓库及相关员工的授权范围。","Check the warehouse assignments for your account and any affected staff."],
  RECORD_CONFLICT:["编码重复或记录状态已变化。请核对现有记录后再提交。","Check for a duplicate code or a changed record before submitting again."],
  INVALID_REQUEST:["请核对必填项、编码格式和数值范围后再提交。","Check required fields, code formats and numeric limits before submitting again."],
  INVALID_INPUT:["请核对技能编码及已发布的品类和服务范围。","Check the skill code against the published category and service."],
  ADDRESS_REQUIRED:["请先绑定收件地址，再启用仓库。","Assign a receiving address before activating the warehouse."],
  ADDRESS_SNAPSHOT_NOT_DELIVERABLE:["请选择中国大陆可投递的仓库地址。","Select a deliverable warehouse address in mainland China."],
  INVALID_ADDRESS_PURPOSE:["地址用途不匹配，请重新选择收件或发件地址。","Select the correct receiving or dispatch address."],
  REGION_DATASET_NOT_READY:["暂无已发布的区划版本，请先核实区划。","No active region dataset. Check the published version first."],
  INVALID_REGION_PATH:["区划层级不匹配，请重新搜索并核对完整路径。","Search again and verify the full region hierarchy."],
  REGION_REQUIRED:["请先选择收发区域。","Select the receiving or dispatch area."],
  ZONE_REQUIRED:["请先建立至少一个启用的库区。","Create at least one active zone first."],
  ZONE_WAREHOUSE_MISMATCH:["库区不属于当前仓库，请重新选择。","Choose a zone in the selected warehouse."],
  ZONE_DISABLED:["库区已停用，请选择有效库区。","This zone is disabled. Choose an active zone."],
  ZONE_NOT_ACTIVE:["库区不可用，请选择有效库区。","The zone is unavailable. Choose an active zone."],
  WAREHOUSE_ARCHIVED:["仓库已归档，不能再修改。","This warehouse is archived and cannot be changed."],
  ALREADY_ARCHIVED:["仓库已归档，请刷新仓库列表。","Already archived. Refresh the warehouse directory."],
  WAREHOUSE_HAS_ACTIVE_DEPENDENCIES:["仍有未解除的依赖，请刷新并核对停用影响。","Refresh the archive impact and clear the outstanding dependencies."],
  WAREHOUSE_NOT_ACTIVE:["仓库未启用，请核对收发及履约开关。","Check operating controls for this inactive warehouse."],
  WAREHOUSE_NOT_OPERATIONAL:["草稿或归档仓库不能预留库位。","Bins cannot be reserved in draft or archived warehouses."],
  LOCATION_IN_USE:["库位有在库实物或预留，不能停用。","A bin holding inventory or reservations cannot be disabled."],
  LOCATION_FULL:["可用容量不足，请核对预留数量或另选库位。","Insufficient capacity. Check the reservation size or choose another bin."],
  CAPACITY_BELOW_OCCUPANCY:["容量不能低于在库和预留总量。","Capacity cannot be lower than the total held and reserved."],
  LOCATION_UNAVAILABLE:["库位已停用或冻结，请另选库位。","The bin is disabled or frozen. Choose another bin."],
  BIN_WAREHOUSE_UNASSIGNED:["请先将库位归入仓库。","Assign the bin to a warehouse first."],
  RESERVATION_NOT_ACTIVE:["预留已失效，请重新核对库位容量。","This reservation is no longer active. Recheck bin capacity."],
  CROSS_WAREHOUSE_LOCATION_FORBIDDEN:["请选择同一仓库的库位。","Choose a bin in the same warehouse."],
  CROSS_WAREHOUSE_NESTING_FORBIDDEN:["容器不能跨仓嵌套。","Containers must be nested within one warehouse."],
  CONTAINER_NOT_ACTIVE:["容器不可用，请刷新后选择可用容器。","Refresh and choose an active container."],
  CONTAINER_CYCLE_DETECTED:["不能把容器放入自身或其下级容器。","A container cannot be placed inside itself or a child container."],
  CONTAINER_HAS_CHILDREN:["容器内还有下级容器，暂不能调出。","A container with nested containers cannot be dispatched."],
  CONTAINER_WAREHOUSE_MISMATCH:["请选择发出仓的容器。","Choose a container from the source warehouse."],
  INVALID_TRANSFER_ROUTE:["发出仓与目的仓不能相同。","Source and destination must be different warehouses."],
  SOURCE_WAREHOUSE_INVALID:["当前仓库不允许调出。","This warehouse cannot dispatch transfers."],
  DESTINATION_WAREHOUSE_UNAVAILABLE:["目的仓暂不能接收调拨，请核对收货状态。","The destination cannot accept transfers. Check its receiving controls."],
  TRANSFER_DISCREPANCY_OPEN:["该容器仍有调拨差异，不能再次调出。请回到调拨单核对实收。","This container has an unresolved discrepancy. Check the original receipt before another transfer."],
  TRANSFER_NOT_RECEIVABLE:["调拨单当前不可签收，请刷新并核对状态。","Refresh the transfer. Its current state does not allow receipt."],
  CONSUMABLE_DISABLED:["耗材已停用，不能调整库存。","Stock cannot be adjusted for a disabled supply."],
  INSUFFICIENT_CONSUMABLE_STOCK:["库存不足，请核对现存数量及本次变动。","Check the movement quantity against the stock on hand."],
  STATION_CODE_EXISTS:["工位编号已存在，请核对后更换编号。","Station code already exists. Check the station or choose another code."],
  WORKSTATION_WAREHOUSE_MISMATCH:["工位不属于本仓，请重新选择。","Choose a workstation in this warehouse."],
  SELF_CERTIFICATION_FORBIDDEN:["不能审批自己的质检资质。请由另一名有权限的员工审核。","Another authorized employee must review your certification."],
  STAFF_INACTIVE:["员工账号未启用，请先核对员工状态。","Check the employee’s account status. The account is inactive."],
  DEVICE_OR_FINGERPRINT_EXISTS:["资产编号或设备实例已登记，请核对设备档案。","The asset code or device instance is already registered. Check the device record."],
  DEVICE_OR_FINGERPRINT_CONFLICT:["资产编号或设备实例与已登记或撤销的设备冲突，请核对设备档案。","The asset code or instance conflicts with a registered or revoked device. Check the device record."],
  PREREGISTRATION_REQUIRED:["本仓仅允许预登记设备，请先核对预登记档案。","Only preregistered devices can apply here. Check the device record first."],
  PREREGISTERED_CODE_MISMATCH:["资产编号与预登记记录不符。","The asset code does not match the preregistration."],
  PREREGISTERED_FINGERPRINT_MISMATCH:["设备实例与预登记记录不符。","The device instance does not match the preregistration."],
  PREREGISTERED_ROLE_MISMATCH:["设备用途与预登记记录不符。","The device role does not match the preregistration."],
  PREREGISTERED_OWNERSHIP_MISMATCH:["设备归属与预登记记录不符。","Ownership does not match the preregistration."],
  SELF_APPROVAL_FORBIDDEN:["不能审批自己的设备申请。请由另一名有权限的员工审核。","Another authorized employee must review your device request."],
  INVALID_DEVICE_HANDOFF_KEY:["尚未批准。请选择受控设备的 RSA 公钥（至少 2048 位，PEM 格式），请勿上传私钥。","Approval not applied. Choose the managed device’s RSA public key (PEM, at least 2048 bits), never a private key."],
  DEVICE_REQUEST_CHANGED:["设备关联已变化，请刷新并重新核对申请。","Device assignment changed. Refresh and review the request."],
  REQUEST_NOT_PENDING:["申请已处理，请刷新查看结果。","This request was already handled. Refresh to see the decision."],
  DEVICE_NOT_PENDING_APPROVAL:["设备已不在待审批状态，请刷新核对。","The device is no longer awaiting approval. Refresh its status."],
  ALREADY_REVOKED:["授权已撤销，请刷新核对。","Access was already revoked. Refresh the device record."],
  INVALID_CALIBRATION_DUE_AT:["下次校准日期必须晚于当前时间。","The next calibration must be in the future."],
  INVALID_LOG_OUTCOME:["维护事项与结果不匹配，请重新选择。","Choose a valid outcome for this service event."],
  INVALID_SCALE_WEIGHT:["净重应等于毛重减皮重，差值不得超过允差。","Net weight must equal gross minus tare within tolerance."],
};

export function facilityWriteError(l:Locale,code?:string,status?:number) {
  if (code==="NETWORK_ERROR") return l("连接中断，保存结果未知。请保持输入不变，重试核对同一请求。","Connection lost. The request may already be saved. Retry without changing the inputs to check the same request.");
  if (status===401) return l("员工登录已失效，请重新验证身份。","Your staff session expired. Sign in again.");
  if (code==="TRANSFER_ITEM_REVIEW_REQUIRED" || code==="TRANSFER_CONTAINER_CHANGED")
    return l("容器、实物或库位需发出仓核实。仅凭件数不能迁移实物归属和保管记录。","Ask the source site to verify the container, items and bins. A transfer count alone cannot move inventory or its custody records.");
  if (code && Object.hasOwn(failures,code)) return l(...failures[code]);
  const fallback = status===403 ? l("当前账号无权执行此操作，请核对岗位权限和仓库范围。","Check your role and warehouse scope. This action is not permitted.")
    : l("未能确认操作结果，请刷新核对记录后再试。","Unable to confirm the result. Refresh and check the record before retrying.");
  return l(localizeErrorCode(code,"zh-CN",fallback),localizeErrorCode(code,"en-US",fallback));
}
