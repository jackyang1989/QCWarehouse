import {authorizeSignatureUpload,checkSignatureUpload,pickupUpload} from "./pickup-evidence";
import {pickupChange,changePickup,revealPickup} from "./pickup-authorization";
import { getPaidScopeRecovery, paidScopeRecoverySchema, writePaidScopeRecovery } from "./paid-scope-recovery";
import { createCartonInspection, createCartonInspectionSchema } from "./carton-inspection";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { parse } from "yaml";
import { z } from "zod";
import { transaction, pool, type DB } from "../db";
import { actorFrom, appOrigin, closeCustomerAccount, completeRegistration, confirmBackupEmail, confirmEmailChange, cookie, csrfCookie, csrfTokenFor, currentTerms, customerPreferences, decideAccountRecovery, demoSwitchAccount, executeAccountRecovery, finishProvider, getCookie, linkProviderIdentity, listIdentities, listSessions, pendingProvider, publicPolicy, readAccountRecoveryStatus, readRecoveryProgress, reportDownloadSignature, reportShareToken, requestAccountRecovery, requestBackupEmail, requestEmailChange, requestIdentityRemoval, requireStaffMfa, revokeOtherSessions, revokeSession, runOtpVerification, staffSignIn, staffUpdateUserRoles, staffUpdateUserStatus, startCustomerReauth, startOtp, startProvider, startProviderAccountRefresh, unlinkIdentity, updateCustomerPreferences, verifyCsrfToken, verifyCustomerReauth, verifyOtp } from "./auth";
import { readSignedLegacyPdf, requirePublishedPdf } from "./legacy-report-delivery";
import { Problem, audit, guard, hash, idempotent, isDemo, lock, one, organization, role, uuid, type Actor } from "./common";
import { integrationPreflight, signInMethods } from "./integrations";
import { failedJobs, retryFailedJob, triggerScheduledJobNow } from "./worker";
import { cancelOutboxJob, getWorkerOperationsOverview, pauseScheduledJob, reconcileUnknownOutcomeOutboxJob, resumeScheduledJob } from "./worker-runtime";
import { quotePolicy, quotePolicyInput, saveQuotePolicy } from "./quote-policy";
import { customerEmailDeliveryStatus, createNotificationTemplateDraft, emailChannelReadiness, listNotificationTemplates, publishNotificationTemplate, receivePostmarkWebhook, receiveResendWebhook, retryEmailDelivery, staffEmailDeliveries } from "./email";
import { adminCommunicationHistoryQuerySchema, getAdminCommunicationDetail, getCustomerNotificationDetail, getStaffNotificationDetail, listAdminCommunicationHistory, listStaffInbox, markAllStaffInboxRead, markStaffInboxRead, runLegacyReconciliation, staffNotificationQuerySchema } from "./communications";
import { completeOwnerSetup, finishOwnerSchema, startOwnerSchema, startOwnerSetup } from "./owner-bootstrap";
import { openingSetup } from "./opening-setup";
import { activateLegalEntity, createLegalEntityDraft, createMerchantInstance, evaluateOpeningReadinessMatrix, legalEntityCreateSchema, listLegalEntities, listMerchantInstances, merchantInstanceCreateSchema, merchantInstanceStatusSchema, retireLegalEntity, transitionMerchantInstanceStatus } from "./legal-merchants";
import { changeStaffPassword, lockStaffControlSession, staffPasswordChangeSchema } from "./staff-password";
import { acceptStaffInvitation, createAndInviteStaff, getStaffDetail, listStaffDirectory, offboardStaffAccount, previewStaffInvitation, resendStaffInvitation, revokeAllStaffSessions, revokeStaffInvitation, staffAcceptInviteSchema, staffInviteSchema, staffOffboardSchema, startStaffInvitationMfa } from "./staff-lifecycle";
import { rbacRevisionSchema, rbacRevisionDecisionSchema, writeRoleRevision, writeLegacyRbac, type LegacyRbacMutation, computeEffectiveStaffPermissions, listRbacRoles, previewRbacRoleImpact, rbacAssignmentSchema, rbacRoleDraftSchema } from "./rbac-admin";
import { createAddressSnapshot, createAddressSnapshotSchema, createRegionAlias, getActiveRegionOverview, getAddressSnapshot, getRegionDetail, importRegionDatasetDraft, listRegionChildren, listRegionDatasetVersions, parseChineseAddress, parseChineseAddressSchema, publishRegionDatasetVersion, regionAliasCreateSchema, regionChildrenQuerySchema, admitRegionImport, readRegionImport, regionPathValidateSchema, regionSearchQuerySchema, revokeRegionAlias, rollbackRegionDatasetVersion, searchRegions, validateRegionPath } from "./regions";
import { seedAuthoritativeChinaRegions } from "./regions-seed";
import { adjustConsumableStock, archiveWarehouse, batchCreateWarehouseBins, binGovernanceSchema, consumableAdjustSchema, consumableCreateSchema, containerCreateSchema, containerMoveSchema, createAndDispatchTransfer, createPackagingConsumable, createWarehouse, createWarehouseContainer, createWarehouseZone, getWarehouseDetail, listPackagingConsumables, listWarehouses, locationReserveSchema, moveOrNestContainer, previewWarehouseDeactivationImpact, receiveWarehouseTransfer, recommendEmptyLocations, recommendLocationsQuerySchema, releaseLocationReservation, reserveLocationSpace, transferDispatchSchema, transferReceiveSchema, updateBinGovernance, updateWarehouseControls, warehouseBinBatchSchema, warehouseControlsSchema, warehouseCreateSchema, warehouseZoneCreateSchema } from "./warehouses";
import { claimDeviceLease, createWorkstation, decideDeviceAuthorization, deviceAccessPolicySchema, deviceCalibrationOrFaultSchema, deviceDecisionSchema, deviceHeartbeat, deviceHeartbeatSchema, deviceLeaseClaimSchema, devicePreregisterSchema, deviceRequestSchema, deviceRevokeSchema, evaluateServiceSellability, getDeviceAccessPolicy, grantOrUpdateSkill, listDeviceAuthRequests, listDevices, listInspectorSkills, listStaffOwnNotifications, listWorkstations, markStaffNotificationRead, preregisterDevice, recordDeviceCalibrationOrFault, releaseDeviceLease, requestDeviceAuthorization, revokeDevice, revokeSkillGrant, sellabilityQuerySchema, setDeviceAccessPolicy, skillGrantSchema, skillRevokeSchema, updateWorkstationStatus, workstationCreateSchema, workstationStatusSchema } from "./workstations-devices";
import { shiftHandover } from "./shift-handover";
import { authorizeShiftRecovery,recoveryUploadSchema } from "./shift-recovery";
import { acceptTaskHandover, assignWorkItem, cancelTaskHandover, claimTaskLease, evidenceSubmitWithLeaseSchema, handoverAcceptSchema, handoverCancelSchema, handoverInitiateSchema, initiateTaskHandover, listDispatchWorkItems, listQuarantinedEvidence, listStaffShifts, pauseWorkItem, quarantineResolveSchema, registerDispatchWorkItem, resolveQuarantinedEvidence, resumeWorkItem, revokeStaffActiveLeases, staffShiftStatusSchema, staffShiftUpsertSchema, submitEvidenceWithLease, taskLeaseClaimSchema, updateStaffShiftStatus, upsertStaffShift, workItemAssignSchema, workItemPauseSchema, workItemRegisterSchema } from "./scheduling-dispatch";
import {
  getCaptureTechVerificationOverview,
  issueIsolatedCaptureProbeCommand,
  issueProbeCommandInputSchema,
  recordCaptureRouteDecision,
  recordCaptureTechVerificationRun,
  recordRouteDecisionInputSchema,
  recordVerificationRunInputSchema,
} from "./capture-tech-verification";
import { abortStorageUpload, authorizePrivateObjectRead, authorizePublicAssetUpload, authorizeStorageUpload, authorizeStorageUploadSchema, completeStorageUpload, completeStorageUploadSchema, deleteStorageObjectControlled, deleteStorageObjectSchema, handleLocalTransferGet, handleLocalTransferPut, issueMultipartPartUrl, listProviderCapabilities, multipartPartUrlSchema, recordBlockedDeletionAudit, streamPrivateObjectResponse, streamPublicAssetResponse } from "./storage-service";
import { createStorageInstance, createStorageMigrationJob, deleteStorageInstance, getStorageInstanceDetail, getStorageMigrationJob, getStorageRuntimeSettingsWithLocalStatus, getStorageUsageMetrics, listStorageInstances, listStorageMigrationJobs, pauseStorageMigrationJob, probeLocalStorageEndpoint, probeStorageInstance, resumeStorageMigrationJob, retryFailedMigrationItems, revokeStorageInstanceSecret, rollbackStorageInstanceSecret, rollbackStorageMigrationJob, runStorageMigrationBatch, saveStorageInstanceSecret, saveStorageSecretSchema, revokeStorageSecretSchema, rollbackStorageSecretSchema, switchPrimaryStorageInstance, transitionStorageInstanceState, updateStorageInstance, updateStorageRuntimeSettings } from "./storage-hub";
import { authorizeEvidenceUpload, authorizeEvidenceUploadSchema, cancelCaptureCommand, cancelCaptureCommandSchema, cleanupExpiredUnfinishedUploads, completeEvidenceUpload, getEvidenceDetail, issueCaptureCommand, issueCaptureCommandSchema, linkEvidenceSchema, linkEvidenceToEntity, listEvidenceSyncQueue, resolveQuarantinedEvidenceRecord, resolveQuarantineEvidenceSchema, retryMediaProcessingJob } from "./capture-evidence";
import { cancelMediaExportJob, createCostRateCardSchema, createExportJobSchema, createMediaExportJob, createMediaRetentionRequest, createRetentionRequestSchema, createStorageCostRateCard, decideMediaRetentionRequest, decideRetentionRequestSchema, getAdminMediaDetail, getAdminMediaStats, getDeviceMediaHistory, getEmployeeMediaHistory, getMediaExportJob, listAdminMediaCenter, listMediaExportJobs, listMediaReconciliationAnomalies, listMediaRetentionRequests, listRevocationTombstones, replayRevocationTombstones, resolveMediaReconciliationAnomaly, rollbackLegacyMigrationPointers, runMediaReconciliation, streamAdminMediaObject, switchVerifiedLegacyMigrationPointers } from "./media-center";
import { createImmutableLocaleSnapshot, createLocaleSnapshotSchema, decideDynamicTranslation, decideDynamicTranslationSchema, getAdminI18nOverview, getLocalePreferencesForActor, listDynamicTranslations, listRegisteredLocales, markEntityTranslationsStale, markTranslationsStaleSchema, publicLocaleSelectionSchema, setPublicLocalePreference, toggleLocaleStatusSchema, toggleRegisteredLocale, updateActorLocalePreferences, updateLocalePreferencesSchema, upsertDynamicTranslation, upsertDynamicTranslationSchema } from "./i18n-service";
import { applyCandidateSchema, applyTranslationCandidate, cancelTranslationBatch, createBatchSchema, createTranslationBatch, exportTranslationBatchCsv, getTranslationBatchDetail, getTranslationDiff, listTranslationBatches, pauseTranslationBatch, previewBatchSchema, previewTranslationBatch, publishCheckSchema, publishEntityTranslations, publishEntityTranslationsSchema, assertRequiredLocalesReadyForPublish, rejectTranslationCandidate, requestFieldOrFormTranslation, requestTranslationSchema, resumeTranslationBatch, retryFailedBatchItems } from "./translation-workflow";
import { appendAiModelRateVersion, appendAiRateSchema, approveAiModel, approveAiProviderInstance, createAiInstanceSchema, createAiProviderInstance, deprecateAiModel, getAdminAiCostLedger, getAdminAiOverview, listAiInvocations, manualAiModelSchema, probeAiProviderInstance, recordAiCostReconciliation, registerAiModelManual, revokeAiInstanceSecret, revokeAiSecretSchema, runSyntheticTranslationTest, saveAiInstanceSecret, saveAiSecretSchema, syncAiProviderModels, syntheticTestSchema, transitionAiInstanceLifecycle, updateAiInstanceSchema, updateAiProviderInstance, upsertAiBudgetPolicy, upsertBudgetPolicySchema } from "./ai-service";
import { approveGlossaryTerm, cancelTranslationJob, createGlossaryTerm, createGlossaryTermSchema, createPromptDraft, createPromptDraftSchema, createPurposeRouteDraft, createPurposeRouteSchema, enqueueTranslationJob, enqueueTranslationJobSchema, getTranslationJobDetail, invalidateTenantTranslationCache, listEvalRuns, listGlossaryTerms, listPromptVersions, listPurposeRoutes, publishPromptVersion, publishPurposeRoute, retryTranslationJob, retryTranslationJobSchema, reviewEvalHumanQaSchema, reviewEvalRunHumanQa, rollbackPromptVersion, rollbackPurposeRoute, runEvalSuiteSchema, runTranslationEvalSuite, seedDefaultAiPrompts, seedDefaultEvalCases } from "./ai-translation-service";
import { initializeKnowledgeBase } from "./knowledge-seed";
import { initializeMeasurementTemplates } from "./measurement-seed";
import { initializeUnifiedPricing } from "./pricing-seed";
import { initializeLaborAndCostDefaults } from "./labor-cost-seed";
import { deletePublicRetiredRoute, getAdminPublicContactConfig, getPublicContactConfig, listPublicRetiredRoutes, resolvePublicRetiredRoute, routeStatusQuerySchema, updatePublicContactConfig, upsertPublicRetiredRoute } from "./public-website";
import { archiveCmsPage, assertPublicFunnelRateLimit, createCmsPreviewToken, createPublicMediaAsset, diffCmsPageVersions, getAdminWebsiteFunnelSummary, getAdminWebsiteOverview, getAdminWebsiteSeoAudit, getCmsPageDetail, getCmsPreviewByToken, getPublicCmsNavigation, getPublicCmsPage, listCmsPages, listPublicMediaAssets, publishCmsPage, recordPublicFunnelEvent, requestCmsPageTranslation, revokePublicMediaAsset, rollbackCmsPageVersion, saveCmsPageDraft, seedWebsiteCms, submitCmsPageForReview, updatePublicMediaAsset } from "./website-cms";
import { publicPriceExamples } from "./public-commerce";
import { assertPublicEstimateRateLimit, calculatePublicMultiGroupEstimate, createAnonymousEstimateDraft, deleteAnonymousEstimateDraft, getAnonymousEstimateDraft, updateAnonymousEstimateDraft } from "./public-estimator";
import { claimAnonymousEstimateDraft, listCustomerDraftClaims, previewAnonymousDraftClaim } from "./draft-claim";
import { normalizeLocaleTag } from "./locale-contract";
import { approveAndSendStructuredManualQuote, confirmGuestInquiryVerification, declinePublicManualQuoteByToken, getAdminInquiryDetail, getPublicManualQuoteByToken, listAdminInquiries, saveStructuredManualQuoteDraft, startGuestInquiryVerification, submitStructuredInquiry, submitStructuredManualQuote, updateAdminInquiry, withdrawStructuredManualQuote } from "./inquiries-manual-quotes";
import { acceptManualQuoteSchema, declineMyManualQuote, declineMyManualQuoteSchema, executeAcceptManualQuote, getMyManualQuotePreview, listMyManualQuotes } from "./manual-quote-claims";
import { assessOrderInstruction, authorizeInstructionSchema, authorizeOrderInstruction, cancelInstructionSchema, cancelOrderInstruction, clarifyInstructionSchema, createOrderInstructionSchema, getCustomerInstructionDetail, getStaffInstructionDetail, listOrderInstructionsForCustomer, listStaffInstructions, requestInstructionClarification, respondToInstructionClarification, saveManualInstructionTranslation, staffAssessInstructionSchema, staffClarificationSchema, staffSaveTranslationSchema, staffSupersedeInstructionSchema, submitOrderInstruction, supersedeOrderInstruction } from "./order-instructions";
import { acknowledgeTaskInstruction, acknowledgeTaskInstructionSchema, applyInstructionSchema, applyOrderInstructionToTasks, previewInstructionApplication, proposeStaffInstructionSchema, proposeStaffOrderInstruction } from "./instruction-application";
import { archiveTemplateVersion, bridgeAckSchema, cancelPrintJob, cloneLabelTemplate, createLabelTemplate, createPrintJob, createTemplateDraftVersion, getLabelTemplateDetail, getPrintJobDetail, jobReadbackSchema, listLabelTemplates, listPrinterDevices, listPrintJobs, pairPrinterBridge, publishTemplateVersion, recordBridgeAck, reprintJobSchema, reprintPrintJobItems, retryFailedPrintJobItems, testPrintLabelTemplate, updateTemplateDraftVersion, upsertPrinterDeviceConfig, verifyPrintJobReadback, voidPrintItemSchema, voidPrintJobItem } from "./label-templates";
import { addCartServiceGroup, addCartServiceGroupSchema, b2bProfileUpdateSchema, createCommerceCart, createCommerceCartSchema, freezeCartQuoteReceivableLinkSchema, freezeCommerceQuoteReceivableLink, getAdminCustomerB2bProfile, getCommerceCart, getCustomerB2bProfile, listCustomerProductHistory, precipitateCustomerProductHistory, precipitateHistoryProductSchema, resolveReceivingCodeAttribution, rotateCustomerReceivingCode, rotateReceivingCodeSchema, splitCustomerProductHistory, splitHistoryProductSchema, staffCustomerRestrictionSchema, updateAdminCustomerRestriction, updateCustomerB2bProfile, updateCustomerProductHistory, updateHistoryProductSchema } from "./commerce-domain";
import { abandonCustomerCommerceCart, addCartFromHistorySchema, addCartFromProductHistory, applyCartModulesBatch, applyModulesBatchSchema, cartCheckoutSchema, deleteCartServiceGroup, duplicateCartServiceGroup, getActiveCustomerCart, getCustomerCommerceCatalog, listCustomerCallableGoldenSamples, listCustomerCommerceCarts, prepareCartCheckout, repriceCartSchema, repriceCommerceCart, updateCartServiceGroup, updateCartServiceGroupSchema, updateCommerceCart, updateCommerceCartSchema } from "./commerce-cart";
import { cartPayInputSchema, executeCartPayment, executeRenewCartOrderQuote, getOrderPaymentContext, releaseExpiredCartCheckout, renewCartOrderQuoteSchema } from "./commerce-checkout";
import { currentExitOperator, listExitReviews, withdrawExitRequest, withdrawExitSchema } from "./pre-report-exit";
import { requireLiveStaffSession } from "./staff-session-read";
import { createAttributionRequestSchema, createParcelAttributionRequest, createPreReportExitRequest, getOrderSendItemsContext, linkExistingParcelToOrderGroups, linkOrderParcelInputSchema, listCustomerAttributionRequests, parcelClaimJsonSchema, preReportExitRequestSchema, registerOrderParcels, registerOrderParcelsInputSchema, resolveAttributionRequestSchema, resolveParcelAttributionRequest, reviewPreReportExitRequest, reviewPreReportExitSchema, submitParcelClaim, updateOrderParcelBinding, updateOrderSendItemsPreferences, updateParcelBindingSchema, updateSendItemsPreferencesSchema } from "./send-items";
import { initializeCapacitySlaDefaults } from "./capacity-sla-seed";
import { calculateWorkloadAndSla, extendOrderSlaCommitment, getCapacityPolicyDetail, getOrderSlaCommitments, getWarehouseCapacityDashboard, listCapacitySlaPolicies, pauseOrderSlaCommitment, publishCapacityPolicy, resumeOrderSlaCommitment, retireCapacityPolicy, rollbackCapacityPolicy, saveCapacityPolicyDraft, startOrderSlaCommitment, submitCapacityPolicy } from "./capacity-sla-engine";
import { completeLaborEvent, correctLaborEvent, generateStandardCostMatrix, getCostModelDetail, getLaborCostOverview, getLaborStatistics, getOrderCostProfitBreakdown, listCostModels, listLaborBaselines, listLaborEvents, markStaleOpenLaborEventsPendingCalibration, pauseLaborEvent, publishCostModel, recordBackgroundSystemMetric, recordOrderCostEntry, resumeLaborEvent, retireCostModel, rollbackCostModel, saveCostModelDraft, simulateUnitEconomicsAndMargin, startLaborEvent, submitCostModel, updateLaborBaselineAssumption } from "./labor-cost-engine";
import { requireCurrentLaunchOperator, revalidatePublishedCommerce, type ProductionTarget } from "./production-commerce";
import { batchAdjustPricingBook, clonePricingBook, createUnifiedQuote, exportPricingBookSnapshot, getPricingBookDetail, getPricingOverview, getPublicPublishedPricingProjection, getUnifiedQuoteDetail, listPricingBooks, listPricingBookVersions, publishPricingBook, quoteRequestSchema, retirePricingBook, revokeScheduledPricingBookVersion, rollbackPricingBook, runSection43WorkedExamples, savePricingBookDraft, submitPricingBook, verifyAndLockUnifiedQuote } from "./pricing-engine";
import { batchPublishMeasurementTemplates, cloneMeasurementTemplate, getMeasurementOverview, getMeasurementTemplateDetail, listMeasurementTemplates, listMeasurementTemplateVersions, MEASUREMENT_READ_ROLES, publishMeasurementTemplate, retireMeasurementTemplate, rollbackMeasurementTemplate, saveCameraPreset, saveMeasurementTemplateDraft, submitMeasurementTemplate } from "./measurement-templates";
import { batchKnowledgeTransition, cloneProductType, compileKnowledgeTaskBlueprint, exportKnowledgeSnapshot, getCatalogFormSchema, getKnowledgeRevisionHistory, getPublicCatalogKnowledge, listKnowledgeEntities, listKnowledgeOverview, parseKnowledgeKind, publishKnowledgeEntity, retireKnowledgeEntity, rollbackKnowledgeEntity, saveKnowledgeEntity, submitKnowledgeEntity } from "./knowledge-base";
import {
  calculateCustomerFreightEstimate,
  calculateFreightInputSchema,
  calculatePublicFreightPreview,
  calculateStaffFreightPreview,
  createDeliveryZoneSchema,
  createFreightDeliveryZone,
  createFreightTemplateSchema,
  createFreightTemplateWithDraft,
  createFreightVersionDraft,
  formalBatchFreightQuoteSchema,
  freightVersionDraftInputSchema,
  getAdminFreightOverview,
  issueFormalDispatchFreightQuote,
  listPublicFreightTemplates,
  publishFreightFxRate,
  publishFreightFxSchema,
  publishFreightVersion,
  submitFreightVersionDraft,
} from "./freight-engine";
import { catalog, orderDetail, retiredOrderEntry } from "./orders";
import { advise, assertIntakeParcelAccess, assign, attachPackageOpenPhotos, bindUnmatchedPackageOwner, checkIn, customerIntakeClaims, decideIntakeClaim, getIntakeContext, identifyItem, intakeItems, linkParcelToOrder, lookup, quarantineItem, quarantinePackage, reportPackageQuantityDiscrepancy, requestIntakeClaim, reviewLateComparisonParcel, savePhoto, unassignItem, waybill } from "./intake";
import {
  acknowledgeReconciliationDiscrepancy,
  COMPENSATION_ACTION_KINDS,
  executeDiscrepancyCompensation,
  getEntityCrossLinkGraph,
  getMerchantCurrencyConservationSummary,
  getReconciliationDiscrepancyDetail,
  getSixDimReconciliationOverview,
  listReconciliationDiscrepancies,
  listReconciliationScans,
  RECONCILIATION_DIMENSIONS,
  runSixDimReconciliationScan,
} from "./six-dim-reconciliation";
import {
  decideCommercialApprovalPackage,
  getCommercialApprovalOverview,
  prepareCommercialApprovalPackage,
} from "./commercial-approval";
import {
  exportAdminFinanceOrdersCsv,
  getAdminExecutiveOverview,
  getAdminFinanceOrders,
  getRealProfitAnalytics,
  getStaffStorageAccounting,
  listUnifiedExceptions,
  runProfitPreflightRux10,
  triageUnifiedException,
} from "./exception-profit-center";
import {
  approvePublishConfigVersion,
  exportSanitizedConfigInventory,
  getGlobalConfigInventory,
  getGovernedConfigKeyDetail,
  rollbackGovernedConfigKey,
  runGlobalConfigConsistencyVerification,
  saveGovernedConfigKey,
} from "./global-config-inventory";
import { amendReport, amendReportInput, approveReport, checkTaskCompleteness, createReportDispute, editReportRevision, findInspectionTaskByScan, prepareReportCandidate, readReportCandidate, readReport, recordResults, recordTaskShot, recordTaskStep, reportDesk, returnReport, revisionChanges, staffReport, startTask, submitReport, submitReportRevision, submitTask, taskDetail, translateReportCandidate } from "./inspection";
import {
  autosaveWorkbenchMeasurements,
  autosaveWorkbenchSchema,
  getOrderInspectionWorkbenchIndex,
  reportExceptionSchema,
  reportTaskWorkbenchException,
  resolveExceptionSchema,
  resolveTaskWorkbenchException,
  selectCameraPresetSchema,
  selectTaskCameraPreset,
  translateFindingNoteSchema,
  translateInspectionFindingNote,
} from "./inspection-workbench";
import { approveGoldenBenchmarkCandidate, calloutGoldenBenchmarkForTask, calloutGoldenSchema, executePutawayMove, executePutawayMoveSchema, getComparisonDesk, getPutawayWorkbenchContext, listComparisonAndGoldenQueue, proposeGoldenBenchmarkCandidate, proposeGoldenCandidateSchema, recordSideBySideEvidence, recordSideBySideEvidenceSchema, resealGoldenBenchmarkToVault, resealGoldenSchema, saveComparisonAssessment, saveComparisonAssessmentSchema, sealGoldenBenchmarkSchema, sealGoldenBenchmarkToVault } from "./compare-golden-desk";
import {
  createGoldenCustodyContract,
  freezeGoldenBenchmark,
  freezeGoldenBenchmarkSchema,
  getCustomerGoldenSampleDetail,
  getStaffGoldenBenchmarkDetail,
  listCustomerGoldenSamples,
  listGoldenStoragePolicies,
  listStaffGoldenBenchmarks,
  publishGoldenPolicySchema,
  publishGoldenStoragePolicy,
  replaceGoldenBenchmark,
  replaceGoldenBenchmarkSchema,
  requestGoldenBenchmarkRetrieval,
  retireGoldenBenchmark,
  retireGoldenBenchmarkSchema,
  retrieveGoldenBenchmarkSchema,
  runGoldenSweepAdminAction,
  saveGoldenPolicyDraftSchema,
  saveGoldenStoragePolicyDraft,
  selectGoldenContractSchema,
  unfreezeGoldenBenchmark,
  unfreezeGoldenBenchmarkSchema,
} from "./golden-custody";
import {
  getCustomerWhatsAppProfile,
  getWhatsAppChannelConfig,
  receiveMetaWhatsAppWebhook,
  saveWhatsAppChannelSecret,
  updateCustomerWhatsAppConsent,
  updateWhatsAppChannelConfig,
  upsertCustomerWhatsAppContact,
  upsertWhatsAppApprovedTemplate,
  verifyMetaWebhookChallenge,
} from "./whatsapp-cloud";
import {
  cancelNotificationCampaign,
  createNotificationAutomationRuleDraft,
  createOrPreviewNotificationCampaign,
  getAdminNotificationCenterOverview,
  listNotificationAutomationRules,
  listNotificationCampaigns,
  publishNotificationAutomationRule,
  publishOrScheduleNotificationCampaign,
  retractInAppNotification,
  retryNotificationChannelDelivery,
  sendCorrectionNotification,
} from "./notifications-center";
import { acceptQuote, amendDispatchBatch, calculateShippingPreview, cancelDisposition, checkStorageReminders, closeCompletedOrder, confirmBatch, handover, instruct, LegacyCustodyHold, packShipment, planBatch, publishShippingRate, quoteBatch, readDispatchBatch, receiveReturn, releaseReferenceSample, storageQuote } from "./dispatch";
import { archiveCustomerAddress, archiveCustomerAddressSchema, createCustomerAddress, getCustomerAddressDetail, listCustomerAddresses, listStaffOrgAddressSnapshots, parseCustomerAddress, setDefaultForwarderAddress, setDefaultForwarderSchema, staffCopyAddressSchema, staffCopyAddressSnapshot, updateCustomerAddress } from "./address-book";
import { chargeReceipt, checkout, demoPay, disputeDecisionOnce, orderPayment, orderRefundPayments, refundApprove, refundReject, refundRequest, resolvePaymentDispute, stripeEvent, verifyStripeWithContext } from "./payments";
import { getMerchantInstanceImpact, listMerchantInstanceObligations, listPaymentMerchantInstances, purgeExpiredRawWebhookPayloads, reconcileByMerchant, reconcileByMerchantCsv, reconcileByMerchantFilterSchema, revokeMerchantInstanceSecret, revokeMerchantSecretSchema, saveMerchantInstanceSecret, saveMerchantSecretSchema, switchPrimaryMerchantInstance, switchPrimaryMerchantSchema, testMerchantInstanceConnection, transitionPaymentMerchantSchema, transitionPaymentMerchantStatus } from "./payment-merchants";
import { adminCustomerDetail, adminCustomerFilters, adminCustomersList, adminDisposalDetail, adminDispositionReview, adminDispositionsOverview, adminIncidentDetail, adminInspectionTaskDetail, adminInspectionsOverview, adminPaymentDetail, adminPaymentListFilters, adminPaymentsList, adminRefundDetail, adminRefundListFilters, adminRefundsList, adminStorageLocationDetail } from "./admin-reads";
import { approveTrackingTranslation, correctCustomerParcelTracking, correctStaffTracking, reviewWaybillCorrection, customerParcelContext, providerCallback, refreshTracking, submitTrackingTranslation, tracking, trackingAdmin, trackingMonitor, updateTrackingAlert, verificationState, verifyTracking } from "./logistics";
import {
  cancelExternalCartonBooking,
  correctOutboundShipmentWaybill,
  copyShippingField, shippingCopyFieldSchema, getManualCaiNiaoDispatchSheet,
  handoverCartonByScanWithReceipt,
  handoverCartonScanSchema,
  previewAndImportBatchWaybills,
  receiveRejectedShipmentReturn,
  recordCartonActualShippingCost,
  registerManualCartonWaybillIsolated,
  suggestCarrierFromWaybill,
} from "./outbound-handover";
import {
  closeOrderWithSixDimensionGate,
  consumeOrSubstituteConsumable,
  declineScopeRevisionWithExit,
  getOrderClosurePolicy,
  getOrderClosurePrecheck,
  getWarehouseShiftHandoffSummary,
  openOrderPostClosureEvent,
  resolveOrderPostClosureEvent,
  updateOrderClosurePolicy,
} from "./order-closure";
import { adminDesk, inspectionTemplateList, inspectionTemplateReview, bills, customerActions, customerDesk, customerInventory, customerNotifications, customerParcelTab, dispatchQueueStates, items, listCustomerOrders, listCustomerParcels, markAllNotificationsRead, markNotificationRead, notificationCategory, orderLedger, orderLedgerCsv, readOrderByPublicNumber, readStaffObjectSummary, reconcileFinance, referenceSamples, searchStaffOrders, staffOrderDetail, staffOrderFilters, warehouseDesk, warehouseDispatchBatch, warehouseDispatchQueue, warehouseItem, warehousePackage } from "./reads";
import { staffAccess } from "./staff-access";
import { customerDestination, sampleCodePattern, withDestination } from "./portal-routes";
import { customerFulfillmentQuote, customerShipment, orderFulfillmentRecord } from "./fulfillment-reads";
import { renewScopeSupplement } from "./operations";
import { canReadCasePhoto, caseDetail, createPublicInquiry, customerCaseHistory, customerCaseQuery, customerTicketMessage, inquiryCategories, orderInstructionRequest, publicInquiry, replyToCase, requestOrderInstruction, staffTicketEvent, staffTicketQueue, writeStaffTicket } from "./tickets";
import {
  batchAssignStaffTickets,
  completeTicketCollaboration,
  createCustomerSupportCase,
  createCustomerSupportCaseSchema,
  createTicketCollaborationAction,
  customerConfirmOrReopenCase,
  getCustomerSupportOverview,
  getStaffSupportOverview,
  getStaffTicketWorkbenchDetail,
  listSupportCategoriesAndTemplates,
  mergeDuplicateTickets,
  proactiveCreateStaffTicket,
  reopenClosedTicket,
  saveStaffTicketDraft,
  searchStaffSupportQueue,
  sendTranslatedStaffPublicReply,
  translateStaffTicketDraft,
  translateTicketEventMessage,
  updateTicketGovernanceMetadata,
  upsertSupportCategory,
  upsertSupportQuickReply,
} from "./support-center";
import { approveDisposalCase, approveIncidentResolution, approveStocktake, createDisposalCase, createIncident, createLocations, createStocktake, customerReadIncident, customerRespondIncident, executeDisposalCase, listIncidents, listOverdueAndRestrictedQueue, listStocktakes, locationBatchSchema, locationMaster, proposeIncidentResolution, resolveIncidentCompensation, scanStocktakeItem, setLocationActive, storageMovementDesk, submitStocktake } from "./storage";
import { listCategoryLabels, publishCategoryLabel, publishCategoryLabelSchema, saveCategoryLabel, saveCategoryLabelSchema, withdrawCategoryLabel } from "./category-localization";
import { acceptScope, approveCapability, cancelOrder, computeOrderRefundStage, configureLegalEntity, convertOrderToTwo, createCapability, createCategory, createTermsVersion, discrepancyResolutionKind, evaluateLaunchReadiness, exportCustomerPrivacyData, extendOrderArrival, holdOrder, moveItem, newTemplate, orderCaseCategory, retireSkuPriceWrite, publishTemplate, publishTermsVersion, recordLaunchSignoff, requireStagingSignoff, recordRecoveryDrill, recordRehearsalRun, reportIssue, requestCustomerPrivacyAction, requestOrderAfterSales, respondOrderMismatch, resumeOrder, revokeCapability, scopeProposal, scopeReview, setAddress, setDisposalExecutionSwitch, setOfferEnabled, staffSchemas, systemHealthAndBackupCheck, updateBusinessCalendar, updateCategoryStatus, updateWarehouseAddress, upsertOffer } from "./operations";
import {
  approvePrivacyRequest,
  completeManualPrivacyTask,
  createPrivacyExportBundle,
  downloadPrivacyExportBundle,
  evaluateCustomerClosureObligations,
  executePrivacyRequest,
  getStaffPrivacyRequestDetail,
  listCustomerPrivacyRequests,
  listPrivacyRetentionPolicies,
  listStaffPrivacyRequests,
  restrictCustomerAccountForClosure,
  reviewPrivacyRequest,
  revokePrivacyExportBundle,
  verifyPrivacyRequestIdentity,
  withdrawCustomerPrivacyRequest,
} from "./privacy-closure";
import { createReportShare, listPublishedReports, listReportShares, readSharedPhoto, readSharedReport, reportSharingEnabled, revokeReportShare, shareInput, shareTokenPattern } from "./report-shares";
import { auditFilters, readAudit } from "./audit-read";
import { isReinspectionUpload, putReinspectionStaging, completeReinspectionUpload } from "./reinspection-media-flow";
import { completeMediaUpload, createMediaReadUrl, createMediaUploadUrl, putMediaStaging, readMediaBinary, uploadUrlInputSchema } from "./media";
import { decodeLabelImage, labelPrintInputSchema, labelVerifyInputSchema, printLabels, readLabelPdf, readLabelPreviewPng, scanWarehouseCode, verifyLabelReadback } from "./labels";
import { listIntegrationHub, revokeProviderSecret, saveProviderSecret, testProviderConnection, updateIntegrationProvider, validateProviderConfig, type EnvMode, type LifecycleState, type ProviderDomain } from "./integrations-admin";
import { assertStripeCheckoutAllowed, cancelPaypalManualInvoice, customerReportPaypalPaid, executeManualRefund, issuePaypalManualInvoice, listCustomerPaymentChannels, listPaypalManualQueue, reconcileStripeStatus, recordPaypalManualReceipt, requestPaypalManualInvoice, verifyPaypalManualPayment } from "./payment-providers";
import { adminCancelOcrJob, adminListOcrJobs, adminOcrDiagnostics, adminRetryOcrJob, adminTestOcrExtract, confirmOcrCandidates, enqueueOcrJob, getCustomerOcrAvailability, getOcrJobDetail, listCustomerOcrJobs, mergeOcrCandidates, retryOcrJob, splitOcrCandidate, updateOcrCandidate } from "./ocr";
import { attachPurchaseMaterial, attachPurchaseMaterialSchema, confirmPurchaseMaterial, confirmPurchaseMaterialSchema, confirmSizeChartSpec, confirmSizeChartSpecSchema, createSizeChartDraft, createSizeChartDraftSchema, getSizeChartSpecDetail, listCustomerPurchaseMaterials, listCustomerSizeChartSpecs, reviseSizeChartSpec, staffListOrderMaterialsAndSpecs, updateSizeChartDraft, updateSizeChartDraftSchema } from "./size-chart-spec";
import { appendOrderOperationNote, appendTaskOperationNote } from "./order-operation-notes";
import { operationNoteLimit } from "./order-note-limits";
import {
  getMobileWorkbenchHome,
  mobileExecutePutawayMove,
  mobileHandoverCartonIsolated,
  mobileListInbox,
  mobileListPickPackJobs,
  mobileListStocktakes,
  mobileMarkInboxRead,
  mobilePickScanIsolated,
  mobileReceiveParcel,
  mobileRegisterCartonWaybillIsolated,
  mobileReportException,
  mobileScanCode,
  requireMobileScan,
  mobileScanStocktakeItem,
  mobileSealPackCarton,
  mobileSubmitStocktake,
  mobileUpsertPackCarton,
  switchMobileTerminalMode,
  syncMobileOfflineDrafts,
} from "./mobile-workbench";
import {
  computeLaborVerificationSnapshot,
  createLaborVerificationCampaign,
  getLaborVerificationOverview,
  ingestLaborVerificationObservation,
} from "./labor-cost-verification";
import {
  acknowledgeMonitoringAlert,
  dispatchQueuedMonitoringAlerts,
  getMonitoringOverview,
  getPublicLiveness,
  getPublicReadiness,
  resolveMonitoringAlert,
  runMonitoringProbeSweep,
  runPeriodicOpsCheck,
  updateMonitoringAlertChannel,
} from "./monitoring-center";
import {
  createLogicalBackupRun,
  decideProductionRestoreApproval,
  executeIsolatedRestoreVerification,
  getBackupRecoveryCenterOverview,
  requestProductionRestoreApproval,
  updateBackupPolicy,
} from "./backup-recovery-center";
import {
  assertReceivingReadbackAccess,
  batchIdentifyPackageItems,
  batchIdentifySchema,
  closeReceivingSession,
  closeSessionSchema,
  continuousCheckInParcel,
  continuousCheckInSchema,
  getPackageIdentificationWorkspace,
  getReceivingWorkbenchState,
  recordReceivingException,
  recordReceivingExceptionSchema,
  resolveReceivingException,
  resolveReceivingExceptionSchema,
  scanCodeSchema,
  scanReceivingCode,
  startReceivingSession,
  startSessionSchema,
  unpackPackageSchema,
  unpackPackageWithComponents,
  verifyReceivingReadback,
  verifyReceivingReadbackSchema,
} from "./receiving-workbench";
import {
  cancelSamplingPlan,
  cancelSamplingPlanSchema,
  compileSamplingBatchSchema,
  compileSamplingPlanBatch,
  getCustomerOrderExceptionDetail,
  getOrderScopeReconciliation,
  getSamplingContext,
  getSamplingPlanDetail,
  listStaffQueue,
  lockSamplingPlan,
  lockSamplingPlanSchema,
  previewSamplingPlan,
  replaceSamplingItemSchema,
  replaceSamplingPlanItem,
  samplingPreviewSchema,
} from "./sampling-compiler";
import {
  activateNativeCaptureRelease,
  authorizeLocalDeviceCleanup,
  checkContextSwitchGuard,
  claimCapturePairingChallenge,
  getCapturePairingChallengeStatus,
  getBrowserCaptureSession,
  listBrowserCaptureDevices,
  listBrowserRtcSignals,
  nextBrowserPhoto,
  browserRecordingStatus,
  claimBrowserPhoto,
  claimPairingChallengeSchema,
  confirmCapturePairingChallenge,
  confirmPairingChallengeSchema,
  createNativeCaptureRelease,
  createNativeReleaseSchema,
  getTurnRelayConfigSummary,
  getWirelessCaptureChannelOverview,
  issueCapturePairingChallenge,
  issueEphemeralRtcCredentials,
  issuePairingChallengeSchema,
  linkAndVerifyQueueItemEvidence,
  markLocalDeviceCleaned,
  pollCaptureSessionEvents,
  postWebRtcSignal,
  postWebRtcSignalSchema,
  reconnectCaptureSession,
  reconnectCaptureSessionSchema,
  recordCaptureCommandEvent,
  recordCommandEventSchema,
  registerLocalPersistedCapture,
  registerLocalQueueItemSchema,
  rollbackNativeCaptureRelease,
  rollbackNativeReleaseSchema,
  unpairCaptureDevice,
  updateCaptureSessionTelemetry,
  updateLocalUploadProgress,
  updateLocalUploadProgressSchema,
  updateTelemetrySchema,
  upsertTurnConfigSchema,
  upsertTurnRelayConfig,
  verifyQueueEvidenceSchema,
} from "./wireless-capture";
import {
  cameraControlAdjustmentSchema,
  consolePreferencesSchema,
  getCaptureConsolePreferences,
  getPcCaptureConsoleContext,
  requestGalleryImportSchema,
  requestPhoneGalleryImport,
  respondGalleryImportSchema,
  respondPhoneGalleryImport,
  saveCaptureConsolePreferences,
  sendCameraControlAdjustment,
  stopConsoleVideoSchema,
  stopPcConsoleBurst,
  stopPcConsoleVideo,
  triggerConsoleShutterSchema,
  triggerPcConsoleShutter,
} from "./pc-capture-console";
import {
  createDefectSchema,
  createInspectionDefect,
  freezePhotoEditSchema,
  freezePhotoEditVersion,
  getPhotoEditorContext,
  linkDefectEvidence,
  linkDefectEvidenceSchema,
  listTaskDefects,
  qaReturnPhotoEditSchema,
  qaReturnPhotoEditVersion,
  renderPhotoEditVersion,
  savePhotoEditDraft,
  savePhotoEditDraftSchema,
  updateDefectSchema,
  updateInspectionDefect,
} from "./photo-editor";
import {
  claimRenderJobSchema,
  claimReportRenderJob,
  completeRenderJobSchema,
  completeReportRenderJob,
  enqueueRenderJobSchema,
  enqueueReportRenderJob,
  failRenderJobSchema,
  failReportRenderJob,
  freezeReportFacts,
  freezeReportFactsSchema,
  getReportFactsOverview,
  listOrderBusinessReports,
  publishReportVariant,
  publishVariantSchema,
  refreshVariantTranslations,
  refreshVariantTranslationsSchema,
  requestSupplementalReportLocale,
  reviewReportVariantQa,
  reviewVariantQaSchema,
  supplementReportLocaleSchema,
} from "./report-facts";
import {
  createReportTemplate,
  createTemplateInputSchema,
  getReportTemplateDetail,
  listReportTemplates,
  publishReportTemplateVersion,
  rollbackReportTemplateVersion,
  saveDraftVersionInputSchema,
  saveReportTemplateDraftVersion,
  seedDefaultReportTemplates,
  submitReportTemplateVersion,
} from "./report-templates";
import {
  executeReportRenderJobIsolated,
  listReportRenderArtifacts,
  previewReportTemplateVersion,
  previewTemplateSchema,
  readReportRenderArtifactContent,
} from "./report-renderer";
import {
  createReportQaTargetedReturn,
  getBusinessReportQaWorkbench,
  listBusinessReportQaQueue,
  resolveReportQaTarget,
  oneClickGenerateBusinessReportForQa,
  oneClickGenerateSchema,
  publishBusinessReportReleaseIsolated,
  publishBusinessReleaseSchema,
  resolveQaReturnItemSchema,
  resolveReportQaReturnItem,
  targetedReturnSchema,
  verifyQaReturnItemSchema,
  verifyReportQaReturnItem,
} from "./report-qa-publish";
import {
  createBusinessReportShare,
  createBusinessReportShareSchema,
  createCustomerReportLocaleRequest,
  downloadCustomerBusinessReportArtifactIsolated,
  downloadPublicBusinessReportShareFileIsolated,
  downloadPublicSampleReportFileIsolated,
  exportCustomerBusinessReportCsv,
  getCustomerBusinessReportDetail,
  readPublishedReportEvidence,
  getPublishedReportVideo,
  listBusinessReportShares,
  listCustomerBusinessReports,
  listPublicSampleReports,
  readPublicBusinessReportShareIsolated,
  requestSupplementalLocaleSchema,
  revokeBusinessReportShare,
  revokeBusinessReportShareSchema,
  seedAndRenderPublicSampleReportsIsolated,
  verifyPublicBusinessReport,
} from "./customer-reports";
import {
  decideExample, exampleAction, legacyWithdrawal, listExampleDesk, listReleasedExamples,
  prepareExample, prepareReportExample, retireLegacyExample, viewReportExample,
} from "./public-report-catalog";
import {
  approveReportReleaseRevocation,
  closeCorrectionWithOutboundLimitation,
  completeReportCorrectionWithRevision,
  getCustomerReportCorrections,
  getReportCorrectionCaseDetail,
  initiateReportReinspection,
  listReportCorrectionCases,
  openReportCorrectionCase,
  resolveCorrectionBenchmarkImpact,
} from "./report-corrections";
import {
  applyStorageFeeWaiverOrReversal,
  changeBillingSegmentSchema,
  changeStorageBillingSegment,
  getOrderStorageSummaryForCustomer,
  getPublicStoragePolicySummary,
  listStaffStorageClocks,
  listStoragePolicies,
  publishStoragePolicyVersion,
  runStorageAccrualAndReminderCycle,
  saveStoragePolicyDraft,
  saveStoragePolicyDraftSchema,
  seedDefaultStoragePolicyDraft,
  startCustomerWaitingClock,
  startWaitingClockSchema,
  submitStoragePolicyVersion,
  transitionClockSchema,
  transitionStorageClockState,
  waiveStorageFeeSchema,
} from "./ordinary-storage";
import {
  approveOrRejectSecondaryBillingRefund,
  cancelOrExpireSecondaryStatement,
  costLedgerEntrySchema,
  createReceivableObligation,
  createSecondaryBillingStatement,
  decideBillingRefundSchema,
  demoConfirmSecondaryStatementPayment,
  getCustomerUnifiedBillingOverview,
  getSecondaryStatementReceiptForCustomer,
  getUnifiedFinanceReconciliation,
  grantReceivableFreeAuthorization,
  importCarrierCostBatch,
  initiateSecondaryStatementCheckout, runSecondaryCheckout,
  listStaffObligationsAndStatements,
  listStaffSecondaryRefundsAndDisputes,
  manualAdjustmentSchema,
  materializeStorageObligationsForClock,
  openDisputeSchema,
  openOrUpdateSecondaryBillingDispute,
  recordCarrierOrPackingCostEntry,
  recordFinanceManualAdjustment,
  recordPaypalReceiptSchema,
  recordSecondaryPaypalManualReceipt,
  requestBillingRefundSchema,
  requestSecondaryBillingRefund,
  resolveDisputeSchema,
  resolveSecondaryBillingDispute,
  statementCheckoutSchema,
  verifyPaypalReceiptSchema,
  verifySecondaryPaypalManualPayment,
} from "./unified-receivables";
import {
  handlePublicPaymentLinkCheckout,
  handlePublicPaymentLinkSummary,
  issuePaymentLinkSchema,
  issueSignedPaymentLink,
  listStatementPaymentLinks,
  publicCheckoutSchema,
  revokePaymentLinkSchema,
  revokeSignedPaymentLink,
  runStaffBillingReminderDispatch,
  scheduleBillingPaymentReminders,
  scheduleReminderSchema,
} from "./payment-links";
import {
  assertOutboundJobReadyForHandoverIsolated,
  createCartonTemplate,
  createCrossOrderConsolidationPlan,
  getOutboundJobReleaseEligibility,
  getPickPackJobDetail,
  getWarehouseDispatchChannelPolicy,
  issueActualPackFormalQuote,
  listCartonTemplates,
  listCustomerOutboundShipments,
  listStaffPickPackJobs,
  recordPickScan,
  recordPickScanIsolated,
  reopenPackForRepackOrAddressChange,
  sealPackCarton,
  updateWarehouseDispatchChannelPolicy,
  upsertPackCarton,
  verifyPrepaidSellerLabel,
} from "./outbound-packing";

type ContractOperation={
  operationId:string; "x-roles":string[];
  requestBody?:{content:{"application/json":{schema:object}}};
  parameters:{name:string;in:string;schema:{type?:string}}[];
  responses:Record<string,unknown>;
};
const ajv=new Ajv2020({strict:false,allErrors:false});
addFormats(ajv);
const contract=parse(readFileSync(resolve(process.cwd(),"docs/contracts/core.openapi.yaml"),"utf8")) as {
  paths:Record<string,Record<string,ContractOperation>>; components:{schemas:Record<string,object>};
};
const documentId="https://qcwarehouse.invalid/core";
ajv.addSchema({$id:documentId,components:contract.components});
function validateSchema(schema:object) {
  const expanded=JSON.parse(JSON.stringify(schema).replaceAll('"#/components/schemas/',`"${documentId}#/components/schemas/`));
  return ajv.compile(expanded);
}
const operations=Object.entries(contract.paths).flatMap(([path,methods])=>Object.entries(methods).map(([method,op])=>{
  const schema=op.requestBody?.content["application/json"]?.schema;
  return {method:method.toUpperCase(),re:new RegExp("^"+path.replace(/\{[^}]+\}/g,"([^/]+)")+"$"),
    op,path,validate:schema?validateSchema(schema):null,status:Number(Object.keys(op.responses).find(k=>/^2/.test(k))??200)};
}));
const idSchema=z.string().uuid();
const revSchema=z.number().int().positive();
const operationNote=z.object({body:z.string().trim().min(2).max(operationNoteLimit)}).strict();
const emailSchema=z.email().max(254).transform(v=>v.toLowerCase());
const photoKinds=z.enum(["intake_outer","intake_open","label_photo","shot","defect","dispatch","attachment"]);
const publicShareRoute=new RegExp("^/public/report-shares/("+shareTokenPattern+")(?:/photos/(\\d{1,6})/(\\d{1,6})/(\\d{1,6}))?$");
function isPrivatePublicRoute(path:string) {
  return path==="/staff/admin/bootstrap"||path==="/staff/admin/setup"||path.startsWith("/public/report-shares/")||path.startsWith("/public/business-report-shares/")||path.startsWith("/public/reports/verify/")||path.startsWith("/public/manual-quotes/")||path.startsWith("/public/pay/");
}
function privateShareResponse(response:Response) {
  response.headers.set("cache-control","private, no-store");
  response.headers.set("referrer-policy","no-referrer");
  response.headers.set("x-robots-tag","noindex, nofollow");
  return response;
}
function privateJson(value:unknown,status=200,cookies:string[] = []) {
  return privateShareResponse(json(value,status,cookies));
}
function json(value:unknown,status=200,cookies:string[] = []) {
  const headers=new Headers({"cache-control":"no-store"});
  for(const c of cookies) headers.append("set-cookie",c);
  return Response.json(value,{status,headers});
}
function redirect(to:string,cookies:string[] = []) {
  const headers=new Headers({location:to,"cache-control":"no-store"});
  for(const c of cookies) headers.append("set-cookie",c);
  return new Response(null,{status:303,headers});
}
function browserKey(req:Request) { return getCookie(req,"qcw_browser") || uuid(); }
async function input(req:Request) {
  const text=await req.text();
  guard(text.length<=1_000_000,"BODY_TOO_LARGE","Request is too large.",413);
  try { return text ? JSON.parse(text):{}; }
  catch { throw new Problem("BAD_JSON","Invalid JSON request.",400); }
}
function actorRequired(actor:Actor|null):Actor {
  guard(actor,"SIGN_IN_REQUIRED","Sign in to continue.",401);
  return actor;
}
function csrf(req:Request,mode:"session"|"onboarding"|"origin_only"="session") {
  const origin=req.headers.get("origin");
  guard(origin===appOrigin(),"ORIGIN_REJECTED","This request must come from QC Warehouse.",403);
  if(mode==="origin_only") return;
  const secret=mode==="onboarding"?getCookie(req,"qcw_onboarding"):getCookie(req,"session")||getCookie(req,"qcw_onboarding");
  if(secret) {
    guard(verifyCsrfToken(secret,req.headers.get("x-csrf-token")??""),"CSRF_INVALID","Session security token is missing or invalid.",403);
  }
}
function authResult(result:{state:string;secret:string;kind:string}) {
  if(result.state==="signed_in") {
    const age=result.kind==="customer"?2592000:43200;
    return [cookie("session",result.secret,age),csrfCookie(csrfTokenFor(result.secret),age),cookie("qcw_onboarding","",0),cookie("qcw_provider","",0)];
  }
  return [cookie("qcw_onboarding",result.secret,1200),csrfCookie(csrfTokenFor(result.secret),1200),cookie("session","",0),cookie("qcw_provider","",0)];
}
function binary(file:{data:Buffer;mime:string}) {
  return new Response(new Uint8Array(file.data),{headers:{"content-type":file.mime,"cache-control":"private, no-store","x-content-type-options":"nosniff"}});
}
async function supportPhotoForm(req:Request) {
  guard(Number(req.headers.get("content-length")??0)<=8_100_000,"BODY_TOO_LARGE","Photo is too large.",413);
  const form=await req.formData(),file=form.get("photo");
  guard(file instanceof File&&file.size>0&&file.size<=8_000_000,"FILE_INVALID","Choose a photo up to 8 MB.",422);
  return {form,bytes:Buffer.from(await file.arrayBuffer())};
}
async function supportPhotosForm(req:Request) {
  guard(Number(req.headers.get("content-length")??0)<=25_000_000,"BODY_TOO_LARGE","Uploaded photos exceed the 25 MB request limit.",413);
  const form=await req.formData();
  const files=form.getAll("photo").filter((entry):entry is File=>entry instanceof File&&entry.size>0);
  guard(files.length>=1&&files.length<=4,"FILE_INVALID","Attach 1 to 4 evidence photos.",422);
  const photos:Buffer[]=[];
  for(const file of files) {
    guard(file.size<=8_000_000,"FILE_INVALID","Each evidence photo must be 8 MB or smaller.",422);
    photos.push(Buffer.from(await file.arrayBuffer()));
  }
  return {form,photos};
}
async function submitIntakeClaim(req:Request,actor:Actor,key:string) {
  guard(req.headers.get("content-type")?.startsWith("multipart/form-data"),"INVALID_REQUEST","Attach the seller’s shipment photo.",422);
  const {form,bytes}=await supportPhotoForm(req);
  const fields=z.object({tracking_no:z.string().min(5).max(80),carrier_code:z.string().min(1).max(40),advice_id:idSchema.optional()}).parse(
    {tracking_no:form.get("tracking_no"),carrier_code:form.get("carrier_code"),advice_id:form.get("advice_id")||undefined});
  return transaction(db=>idempotent(db,actor.id+":/me/intake-claims",key,{...fields,proof:hash(bytes)},
    ()=>requestIntakeClaim(db,actor,fields,bytes)));
}
async function handleLegacyRbacWrite(
  req:Request,path:string,actor:Actor|null,kind:LegacyRbacMutation["kind"],roleId?:string,
) {
  csrf(req);
  const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key")), raw=await input(req);
  let command:LegacyRbacMutation;
  switch(kind) {
    case "create": command={kind,body:rbacRoleDraftSchema.parse(raw)}; break;
    case "publish": command={kind,roleId:idSchema.parse(roleId),body:z.object({reason:z.string().trim().min(4).max(500)}).parse(raw)}; break;
    case "archive": command={kind,roleId:idSchema.parse(roleId),body:z.object({}).parse(raw)}; break;
    case "assign": command={kind,body:rbacAssignmentSchema.parse(raw)}; break;
    case "remove": command={kind,body:z.object({user_id:idSchema,role_id:idSchema}).parse(raw)}; break;
  }
  return json(await transaction(db=>writeLegacyRbac(db,a,path,key,hash(getCookie(req,"session")),command)),kind==="create"?201:200);
}
async function handleRbacRevision(req:Request,actor:Actor|null,rbacRevisionRoute:RegExpMatchArray) {
  csrf(req);
  const a=actorRequired(actor), roleId=idSchema.parse(rbacRevisionRoute[1]);
  const key=idSchema.parse(req.headers.get("idempotency-key")), raw=await input(req);
  const command=rbacRevisionRoute[2]
    ? {...rbacRevisionDecisionSchema.parse(raw),revision_id:idSchema.parse(rbacRevisionRoute[2]).toLowerCase()}
    : rbacRevisionSchema.parse(raw);
  return json(await transaction(db=>writeRoleRevision(db,a,roleId,command,key,hash(getCookie(req,"session")))),
    rbacRevisionRoute[2] ? 200 : 201);
}
async function handleDispatchRequest(req:Request,path:string,actor:Actor|null) {
  const method=req.method;
  const pickupEvidence=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/cartons\/([a-f0-9-]{36})\/pickup-evidence$/i);
  if(pickupEvidence && method==="POST") {
    csrf(req);
    const body=pickupUpload.parse(await input(req));
    const verification=handoverCartonScanSchema.omit({evidence_ids:true,handed_at:true}).strict().parse(body.verification);
    return privateJson(await transaction(db=>authorizeSignatureUpload(db,actorRequired(actor),hash(getCookie(req,"session")),
      idSchema.parse(pickupEvidence[1]),idSchema.parse(pickupEvidence[2]),body.media,verification)),201);
  }
  const pickupWrite=path.match(/^\/me\/dispatch\/jobs\/([a-f0-9-]{36})\/pickup$/i);
  const pickupRead=path.match(/^\/me\/dispatch\/jobs\/([a-f0-9-]{36})\/pickup-passes\/([a-f0-9-]{36})$/i);
  if(pickupWrite && method==="POST"){
    const session=hash(getCookie(req,"session"));
    return extraWrite(req,path,actor,pickupChange,(db,a,b)=>changePickup(db,a,session,idSchema.parse(pickupWrite[1]),b));
  }
  if(pickupRead && method==="GET"){
    return privateJson(await transaction(db=>revealPickup(db,actorRequired(actor),hash(getCookie(req,"session")),
      idSchema.parse(pickupRead[1]),idSchema.parse(pickupRead[2]))));
  }
  if(path==="/me/dispatch/consolidate" && method==="POST") {
    guard(actorRequired(actor).kind==="customer","FORBIDDEN","Customer session required.",403);
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createCrossOrderConsolidationPlan(db,a,b,hash(getCookie(req,"session"))),201);
  }
  if(path==="/staff/dispatch/pre-report-exit" && method==="POST") {
    return exitStaffWrite(req,path,actor,{operation:"pack"},createCrossOrderConsolidationPlan);
  }
  if(path==="/me/outbound-shipments" && method==="GET") {
    const search=new URL(req.url).searchParams;
    const page=search.get("tab")==="pickup"?z.coerce.number().int().min(1).max(1000000).parse(search.get("page")??"1"):undefined;
    return privateJson(await transaction(db=>listCustomerOutboundShipments(db,actorRequired(actor),page)));
  }
  return null;
}
async function handleStorageRoutes(req: Request, path: string, actor: Actor | null): Promise<Response | null> {
  const method = req.method;
  // ---------- TASK-185 / Batch 3O Controlled Local Storage Transfers ----------
  if (method === "PUT" && path === "/storage/local-transfer") {
    return await handleLocalTransferPut(req);
  }
  if (method === "GET" && path === "/storage/local-transfer") {
    return await handleLocalTransferGet(req);
  }

  // ---------- TASK-185 Object Storage Adapter & Private File Access ----------
  if (method === "GET" && path === "/staff/storage/providers/capabilities") {
    return json(listProviderCapabilities(actorRequired(actor)));
  }
  if (method === "POST" && path === "/storage/objects/authorize") {
    return extraWrite(req, path, actor, authorizeStorageUploadSchema, (db, a, b) => authorizeStorageUpload(db, a, b), 201);
  }
  const stPart = path.match(/^\/storage\/objects\/([a-f0-9-]{36})\/multipart\/part-url$/i);
  if (method === "POST" && stPart) {
    return extraWrite(req, path, actor, multipartPartUrlSchema, (db, a, b) => issueMultipartPartUrl(db, a, idSchema.parse(stPart[1]), b.part_number));
  }
  const stComplete = path.match(/^\/storage\/objects\/([a-f0-9-]{36})\/complete$/i);
  if (method === "POST" && stComplete) {
    csrf(req);
    const a = actorRequired(actor), key = idSchema.parse(req.headers.get("idempotency-key")), data = completeStorageUploadSchema.parse(await input(req));
    const oid = idSchema.parse(stComplete[1]);
    const result = await transaction(db => idempotent(db, a.id + ":" + path, key, data, () => completeStorageUpload(db, a, oid, data))) as { quarantined?: boolean };
    return json(result, result.quarantined ? 422 : 200);
  }
  const stAbort = path.match(/^\/storage\/objects\/([a-f0-9-]{36})\/abort$/i);
  if (method === "POST" && stAbort) {
    return extraWrite(req, path, actor, z.object({}), (db, a) => abortStorageUpload(db, a, idSchema.parse(stAbort[1])));
  }
  const stAccess = path.match(/^\/storage\/objects\/([a-f0-9-]{36})\/access$/i);
  if (method === "GET" && stAccess) {
    const a = actorRequired(actor);
    const oid = idSchema.parse(stAccess[1]);
    const exp = z.coerce.number().int().min(30).max(300).optional().parse(new URL(req.url).searchParams.get("expires") ?? undefined);
    return json(await transaction(db => authorizePrivateObjectRead(db, a, oid, exp)));
  }
  const stStream = path.match(/^\/storage\/objects\/([a-f0-9-]{36})\/stream$/i);
  if (method === "GET" && stStream) {
    const a = actorRequired(actor);
    const oid = idSchema.parse(stStream[1]);
    return streamPrivateObjectResponse(a, oid, req.headers.get("range"));
  }
  const stDelete = path.match(/^\/staff\/storage\/objects\/([a-f0-9-]{36})$/i);
  if (method === "DELETE" && stDelete) {
    const oid = idSchema.parse(stDelete[1]);
    try {
      return await extraWrite(req, path, actor, deleteStorageObjectSchema, (db, a, b) => deleteStorageObjectControlled(db, a, oid, b.reason));
    } catch (err) {
      if (err instanceof Problem && err.code === "DELETION_PROTECTED" && actor) {
        await recordBlockedDeletionAudit(oid, actor, err.message);
      }
      throw err;
    }
  }

  // ---------- TASK-186 Configurable Object Storage Hub (PAGE-M21) ----------
  if (method === "GET" && path === "/staff/admin/storage/runtime-settings") {
    return json(await transaction(db => getStorageRuntimeSettingsWithLocalStatus(db, actorRequired(actor))));
  }
  if (method === "PATCH" && path === "/staff/admin/storage/runtime-settings") {
    return extraWrite(req, path, actor, z.record(z.string(), z.unknown()),
      (db, a, b) => updateStorageRuntimeSettings(db, a, hash(getCookie(req, "session")), b));
  }
  if (method === "POST" && path === "/staff/admin/storage/local/probe") {
    return extraWrite(req, path, actor, z.object({}),
      (db, a) => probeLocalStorageEndpoint(db, a, hash(getCookie(req, "session"))));
  }
  if (method === "GET" && path === "/staff/admin/storage/instances") {
    return json(await transaction(db => listStorageInstances(db, actorRequired(actor))));
  }
  if (method === "POST" && path === "/staff/admin/storage/instances") {
    return extraWrite(req, path, actor, z.record(z.string(), z.unknown()),
      (db, a, b) => createStorageInstance(db, a, hash(getCookie(req, "session")), b), 201);
  }
  const stInstDetail = path.match(/^\/staff\/admin\/storage\/instances\/([a-f0-9-]{36})$/i);
  if (stInstDetail && method === "GET") {
    return json(await transaction(db => getStorageInstanceDetail(db, actorRequired(actor), idSchema.parse(stInstDetail[1]))));
  }
  if (stInstDetail && method === "PATCH") {
    return extraWrite(req, path, actor, z.record(z.string(), z.unknown()),
      (db, a, b) => updateStorageInstance(db, a, hash(getCookie(req, "session")), idSchema.parse(stInstDetail[1]), b));
  }
  if (stInstDetail && method === "DELETE") {
    return extraWrite(req, path, actor, z.object({}),
      (db, a) => deleteStorageInstance(db, a, hash(getCookie(req, "session")), idSchema.parse(stInstDetail[1])));
  }
  const stInstSecret = path.match(/^\/staff\/admin\/storage\/instances\/([a-f0-9-]{36})\/secrets$/i);
  if (stInstSecret && method === "POST") {
    return extraWrite(req, path, actor, saveStorageSecretSchema,
      (db, a, b) => saveStorageInstanceSecret(db, a, hash(getCookie(req, "session")), idSchema.parse(stInstSecret[1]), b));
  }
  const stInstRollback = path.match(/^\/staff\/admin\/storage\/instances\/([a-f0-9-]{36})\/secrets\/rollback$/i);
  if (stInstRollback && method === "POST") {
    return extraWrite(req, path, actor, rollbackStorageSecretSchema,
      (db, a, b) => rollbackStorageInstanceSecret(db, a, hash(getCookie(req, "session")), idSchema.parse(stInstRollback[1]), b));
  }
  const stInstRevoke = path.match(/^\/staff\/admin\/storage\/instances\/([a-f0-9-]{36})\/secrets\/revoke$/i);
  if (stInstRevoke && method === "POST") {
    return extraWrite(req, path, actor, revokeStorageSecretSchema,
      (db, a, b) => revokeStorageInstanceSecret(db, a, hash(getCookie(req, "session")), idSchema.parse(stInstRevoke[1]), b));
  }
  const stInstProbe = path.match(/^\/staff\/admin\/storage\/instances\/([a-f0-9-]{36})\/probe$/i);
  if (stInstProbe && method === "POST") {
    return extraWrite(req, path, actor, z.object({}),
      (db, a) => probeStorageInstance(db, a, hash(getCookie(req, "session")), idSchema.parse(stInstProbe[1])));
  }
  const stInstState = path.match(/^\/staff\/admin\/storage\/instances\/([a-f0-9-]{36})\/state$/i);
  if (stInstState && method === "POST") {
    return extraWrite(req, path, actor, z.record(z.string(), z.unknown()),
      (db, a, b) => transitionStorageInstanceState(db, a, hash(getCookie(req, "session")), idSchema.parse(stInstState[1]), b));
  }
  if (method === "POST" && path === "/staff/admin/storage/switch-primary") {
    return extraWrite(req, path, actor, z.record(z.string(), z.unknown()),
      (db, a, b) => switchPrimaryStorageInstance(db, a, hash(getCookie(req, "session")), b));
  }
  if (method === "GET" && path === "/staff/admin/storage/usage") {
    return json(await transaction(db => getStorageUsageMetrics(db, actorRequired(actor))));
  }
  if (method === "GET" && path === "/staff/admin/storage/migrations") {
    return json(await transaction(db => listStorageMigrationJobs(db, actorRequired(actor))));
  }
  if (method === "POST" && path === "/staff/admin/storage/migrations") {
    return extraWrite(req, path, actor, z.record(z.string(), z.unknown()),
      (db, a, b) => createStorageMigrationJob(db, a, hash(getCookie(req, "session")), b), 201);
  }
  const stMigDetail = path.match(/^\/staff\/admin\/storage\/migrations\/([a-f0-9-]{36})$/i);
  if (stMigDetail && method === "GET") {
    return json(await transaction(db => getStorageMigrationJob(db, actorRequired(actor), idSchema.parse(stMigDetail[1]))));
  }
  const stMigRun = path.match(/^\/staff\/admin\/storage\/migrations\/([a-f0-9-]{36})\/run$/i);
  if (stMigRun && method === "POST") {
    return extraWrite(req, path, actor, z.record(z.string(), z.unknown()),
      (db, a, b) => runStorageMigrationBatch(db, a, hash(getCookie(req, "session")), idSchema.parse(stMigRun[1]), b));
  }
  const stMigPause = path.match(/^\/staff\/admin\/storage\/migrations\/([a-f0-9-]{36})\/pause$/i);
  if (stMigPause && method === "POST") {
    return extraWrite(req, path, actor, z.object({}),
      (db, a) => pauseStorageMigrationJob(db, a, hash(getCookie(req, "session")), idSchema.parse(stMigPause[1])));
  }
  const stMigResume = path.match(/^\/staff\/admin\/storage\/migrations\/([a-f0-9-]{36})\/resume$/i);
  if (stMigResume && method === "POST") {
    return extraWrite(req, path, actor, z.object({}),
      (db, a) => resumeStorageMigrationJob(db, a, hash(getCookie(req, "session")), idSchema.parse(stMigResume[1])));
  }
  const stMigRetry = path.match(/^\/staff\/admin\/storage\/migrations\/([a-f0-9-]{36})\/retry$/i);
  if (stMigRetry && method === "POST") {
    return extraWrite(req, path, actor, z.object({}),
      (db, a) => retryFailedMigrationItems(db, a, hash(getCookie(req, "session")), idSchema.parse(stMigRetry[1])));
  }
  const stMigRollback = path.match(/^\/staff\/admin\/storage\/migrations\/([a-f0-9-]{36})\/rollback$/i);
  if (stMigRollback && method === "POST") {
    return extraWrite(req, path, actor, z.object({}),
      (db, a) => rollbackStorageMigrationJob(db, a, hash(getCookie(req, "session")), idSchema.parse(stMigRollback[1])));
  }
  if (method === "POST" && path === "/staff/admin/storage/public-assets/authorize") {
    return extraWrite(req, path, actor, authorizeStorageUploadSchema, (db, a, b) => authorizePublicAssetUpload(db, a, b), 201);
  }
  return null;
}
async function extras(req:Request,path:string,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  const url=new URL(req.url);
  const share=publicShareRoute.exec(path);
  if(method==="GET"&&share) {
    const response=await transaction(async db=>share[2]===undefined?json(await readSharedReport(db,share[1])):
      binary(await readSharedPhoto(db,share[1],Number(share[2]),Number(share[3]),Number(share[4]))));
    return privateShareResponse(response);
  }
  const pubAsset=path.match(/^\/public\/assets\/([a-f0-9-]{36})\/stream$/i);
  if(method==="GET"&&pubAsset) {
    return streamPublicAssetResponse(idSchema.parse(pubAsset[1]),req.headers.get("range"));
  }
  const versionShares=path.match(/^\/orders\/([a-f0-9-]{36})\/report\/versions\/(\d+)\/shares$/i);
  if(versionShares&&(method==="GET"||method==="POST")) {
    const customer=actorRequired(actor);
    organization(customer);
    const orderId=idSchema.parse(versionShares[1]);
    const version=z.coerce.number().int().min(1).max(2147483647).parse(versionShares[2]);
    if(method==="GET")return json(await transaction(db=>listReportShares(db,customer,orderId,version)));
    csrf(req);
    guard(reportSharingEnabled(),"REPORT_SHARING_DISABLED","Report sharing is currently unavailable.",403);
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const {days}=shareInput.parse(await input(req));
    const token=reportShareToken(customer.id,orderId,version,key);
    const receipt=await transaction(db=>idempotent(db,customer.id+":report-share:"+orderId+":"+version,key,{days},
      ()=>createReportShare(db,customer,orderId,version,days,token)));
    return json({...receipt,url:appOrigin()+"/r/"+token},201);
  }
  const revokeShare=path.match(/^\/me\/report-shares\/([a-f0-9-]{36})$/i);
  if(method==="DELETE"&&revokeShare)return extraWrite(req,path,actor,z.object({}).strict(),
    (db,customer)=>revokeReportShare(db,customer,idSchema.parse(revokeShare[1])));
  if(method==="GET"&&path==="/me/orders") {
    const query=z.string().trim().max(68).parse(url.searchParams.get("q")??"");
    const state=z.string().regex(/^[a-z_]{0,32}$/).parse(url.searchParams.get("state")??"");
    const page=z.coerce.number().int().min(1).max(10000).parse(url.searchParams.get("page")??"1");
    return json(await transaction(db=>listCustomerOrders(db,actorRequired(actor),query,state,page)));
  }
  if(method==="GET"&&path==="/me/inventory") {
    const page=z.coerce.number().int().min(1).max(10000).parse(url.searchParams.get("page")??"1");
    const filter=z.enum(["all","in_warehouse","inspection","inspected","handling","reference"]).parse(url.searchParams.get("filter")??"all");
    const code=z.string().regex(sampleCodePattern).optional().parse(url.searchParams.get("code")??undefined);
    return json(await transaction(db=>customerInventory(db,actorRequired(actor),page,filter,code)));
  }
  if(method==="GET"&&path==="/me/parcels") {
    const tab=customerParcelTab.parse(url.searchParams.get("tab")??"incoming");
    const page=z.coerce.number().int().min(1).max(10000).parse(url.searchParams.get("page")??"1");
    return json(await transaction(db=>listCustomerParcels(db,actorRequired(actor),tab,page)));
  }
  const parcelContext=path.match(/^\/me\/parcels\/([a-f0-9-]{36})\/context$/i);
  if(method==="GET"&&parcelContext) {
    return json(await transaction(db=>customerParcelContext(db,actorRequired(actor),idSchema.parse(parcelContext[1]))));
  }
  if(method==="GET"&&path==="/me/reports") {
    const reference=z.string().trim().min(1).max(120).optional()
      .parse(url.searchParams.get("reference")||undefined)??null;
    const version=z.coerce.number().int().min(1).max(2147483647).optional().parse(url.searchParams.get("version")||undefined)??null;
    const page=z.coerce.number().int().min(1).max(10000).optional().parse(url.searchParams.get("page")??undefined);
    const includeProgress=url.searchParams.get("include_progress")==="1";
    return json(await transaction(db=>listPublishedReports(db,actorRequired(actor),reference,version,url.searchParams.get("latest")==="1",page,includeProgress)));
  }
  if(method==="GET" && path==="/health") {
    await pool.query("select 1");
    return json({status:"ok"});
  }
  if(method==="GET" && path==="/catalog") {
    return json(await transaction(async db=>{
      const knowledge = await getPublicCatalogKnowledge(db);
      const pricing = await getPublicPublishedPricingProjection(db);
      return {
        // Keep historical template identifiers and checklists, never expose SKU
        // tariffs as prices the customer can buy through the current cart.
        offers:(await catalog(db)).map(({ rules: _retiredRules, price_version: _retiredVersion, ...template })=>template),
        knowledge_catalog:knowledge,
        pricing_catalog:pricing,
        ...(url.searchParams.get("examples")==="1"
          ? {pricing_examples:await publicPriceExamples(db,knowledge.product_types,pricing)} : {}),
      };
    }));
  }
  if(method==="GET" && path==="/catalog/form-schema") {
    const offerId=url.searchParams.get("offer_id");
    const productTypeCode=url.searchParams.get("product_type_code");
    return json(await transaction(db=>getCatalogFormSchema(db,{
      offer_id:offerId?idSchema.parse(offerId):null,
      product_type_code:productTypeCode?z.string().trim().regex(/^[a-z0-9_]{2,80}$/).parse(productTypeCode):null,
    })));
  }
  if(method==="GET" && path==="/carriers") return json({carriers:(await pool.query(`select code,labels,
    jsonb_build_object('required',coalesce(phone_rule->>'required'='true',false),
      'format',case when phone_rule->>'format'='last4' then 'last4' else 'full' end) phone_rule,
    case when phone_rule->>'required'='true' then
      case when phone_rule->>'format'='last4' then 'Last four digits of the phone number on the shipping label'
        else 'Phone number on the shipping label' end end format_hint
    from carriers where enabled order by code`)).rows});
  if(method==="GET" && path==="/public/terms") return json({terms:await transaction(db=>currentTerms(db,["terms","privacy","restricted_items","report_notice"]))});
  const policy=path.match(/^\/public\/terms\/(terms|privacy|restricted_items|report_notice)$/);
  if(method==="GET"&&policy) {
    const versions=url.searchParams.getAll("version");
    guard(versions.length<=1&&versions[0]!=="","INVALID_REQUEST","Provide one policy version.",422);
    return json({terms:[await transaction(db=>publicPolicy(db,policy[1],versions[0]??null))]});
  }
  if(method==="GET" && path==="/public/contact-config") {
    return json(await transaction(db=>getPublicContactConfig(db)));
  }
  if(method==="GET" && path==="/public/route-status") {
    const query=routeStatusQuerySchema.parse({path:url.searchParams.get("path")??""});
    const resolved=await transaction(db=>resolvePublicRetiredRoute(db,query.path));
    return json(resolved ?? {found:false,path:query.path});
  }
  if(method==="GET" && path==="/public/cms/navigation") {
    const loc=url.searchParams.get("locale")==="zh-CN"?"zh-CN":"en-US";
    return json(await transaction(db=>getPublicCmsNavigation(db,loc)));
  }
  if(method==="GET" && path==="/public/cms/page") {
    const pagePath=url.searchParams.get("path")??"/";
    const loc=url.searchParams.get("locale")==="zh-CN"?"zh-CN":"en-US";
    return json(await transaction(db=>getPublicCmsPage(db,pagePath,loc)));
  }
  if(method==="POST" && path==="/public/funnel-events") {
    csrf(req,actor?"session":"origin_only");
    const rateKey=idSchema.safeParse(getCookie(req,"qcw_browser")).data
      ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      ?? "anon-public";
    assertPublicFunnelRateLimit(rateKey);
    const body=await input(req);
    return json(await transaction(db=>recordPublicFunnelEvent(db,body)),201);
  }
  if(method==="POST" && path==="/public/estimate") {
    csrf(req,actor?"session":"origin_only");
    const rateKey=idSchema.safeParse(getCookie(req,"qcw_browser")).data
      ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      ?? "anon-public";
    assertPublicEstimateRateLimit(rateKey);
    const body=await input(req);
    return json(await transaction(db=>calculatePublicMultiGroupEstimate(db,body)));
  }
  if(method==="POST" && path==="/public/estimate-drafts") {
    csrf(req,actor?"session":"origin_only");
    const rateKey=idSchema.safeParse(getCookie(req,"qcw_browser")).data
      ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      ?? "anon-public";
    assertPublicEstimateRateLimit(rateKey);
    const browser=idSchema.safeParse(getCookie(req,"qcw_browser")).data??uuid();
    const body=await input(req);
    const created=await transaction(db=>createAnonymousEstimateDraft(db,browser,body));
    return privateJson(created,201,[cookie("qcw_browser",browser,2592000),cookie("qcw_locale",created.locale,31536000)]);
  }
  const anonDraftMatch=path.match(/^\/public\/estimate-drafts\/([A-Za-z0-9_-]{32,128})$/);
  if(anonDraftMatch) {
    const token=anonDraftMatch[1];
    const browser=idSchema.safeParse(getCookie(req,"qcw_browser")).data??"";
    if(method==="GET") {
      return privateJson(await transaction(db=>getAnonymousEstimateDraft(db,browser,token)));
    }
    if(method==="PUT") {
      csrf(req,actor?"session":"origin_only");
      const rateKey=browser || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "anon-public";
      assertPublicEstimateRateLimit(rateKey);
      const body=await input(req);
      const updated=await transaction(db=>updateAnonymousEstimateDraft(db,browser,token,body));
      return privateJson(updated,200,[cookie("qcw_locale",updated.locale,31536000)]);
    }
    if(method==="DELETE") {
      csrf(req,actor?"session":"origin_only");
      return privateJson(await transaction(db=>deleteAnonymousEstimateDraft(db,browser,token)));
    }
  }
  if(method==="GET" && path==="/public/inquiry-categories") {
    const browser=idSchema.safeParse(getCookie(req,"qcw_browser")).data??uuid();
    return json({categories:await transaction(inquiryCategories)},200,[cookie("qcw_browser",browser,3600)]);
  }
  if(method==="POST" && path==="/public/inquiries") {
    csrf(req,actor?"session":"origin_only");
    const data=publicInquiry.parse(await input(req));
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const customer=actor?.kind==="customer"?actor:null;
    const browser=idSchema.safeParse(getCookie(req,"qcw_browser")).data??uuid();
    const scope="public-inquiry:"+(customer?.org??hash(data.email));
    const result=await transaction(db=>idempotent(db,scope,key,data,()=>createPublicInquiry(db,customer,browser,data)));
    return json(result,201,[cookie("qcw_browser",browser,3600)]);
  }
  if(method==="POST" && path==="/public/inquiries/verify/start") {
    csrf(req,actor?"session":"origin_only");
    const browser=idSchema.safeParse(getCookie(req,"qcw_browser")).data??uuid();
    const body=await input(req);
    const result=await transaction(db=>startGuestInquiryVerification(db,browser,body));
    return json(result,202,[cookie("qcw_browser",browser,3600)]);
  }
  if(method==="POST" && path==="/public/inquiries/verify/confirm") {
    csrf(req,actor?"session":"origin_only");
    const browser=idSchema.safeParse(getCookie(req,"qcw_browser")).data??"";
    const body=await input(req);
    return json(await runOtpVerification(db=>confirmGuestInquiryVerification(db,browser,body)));
  }
  if(method==="POST" && path==="/public/inquiries/structured") {
    csrf(req,actor?"session":"origin_only");
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=await input(req);
    const customer=actor?.kind==="customer"?actor:null;
    const browser=idSchema.safeParse(getCookie(req,"qcw_browser")).data??uuid();
    const emailHint=typeof body?.email==="string"?hash(body.email.trim().toLowerCase()):hash(browser);
    const scope="public-inquiry-structured:"+(customer?.org??emailHint);
    const result=await transaction(db=>idempotent(db,scope,key,body,()=>submitStructuredInquiry(db,customer,browser,body))) as {deduplicated?:boolean};
    return json(result,result.deduplicated?200:201,[cookie("qcw_browser",browser,3600)]);
  }
  const publicManualQuoteMatch=path.match(/^\/public\/manual-quotes\/([A-Za-z0-9_-]{32,128})(\/decline)?$/);
  if(publicManualQuoteMatch) {
    const quoteToken=publicManualQuoteMatch[1];
    if(method==="GET" && !publicManualQuoteMatch[2]) {
      return privateJson(await transaction(db=>getPublicManualQuoteByToken(db,quoteToken)));
    }
    if(method==="POST" && publicManualQuoteMatch[2]==="/decline") {
      csrf(req,actor?"session":"origin_only");
      const key=idSchema.parse(req.headers.get("idempotency-key"));
      const body=await input(req);
      const scope="public-manual-quote-decline:"+hash(quoteToken);
      return privateJson(await transaction(db=>idempotent(db,scope,key,body,()=>declinePublicManualQuoteByToken(db,quoteToken,body))));
    }
  }
  if(method==="GET" && path==="/auth/providers") return json(await signInMethods(pool));
  if(method==="GET" && path==="/staff/admin/tracking/health") {
    role(actorRequired(actor),...staffAccess.trackingConfiguration);
    return json({check:"local_configuration_only",...integrationPreflight().kuaidi100});
  }
  const oid=path.match(/^\/auth\/(google|microsoft)\/(start|callback)$/);
  if(method==="GET" && oid) {
    const browser=browserKey(req);
    const provider=oid[1]==="google"?"google":"microsoft";
    const clear=cookie("qcw_provider","",0);
    const next=oid[2]==="start"?customerDestination(url.searchParams.get("next")):null;
    const browserAge=getCookie(req,"qcw_browser")?2592000:3600;
    try {
      if(oid[2]==="start") return redirect(await startProvider(provider,browser,next),[cookie("qcw_browser",browser,browserAge),clear]);
      const result=await finishProvider(provider,url,browser,actor,hash(getCookie(req,"session")));
      const destination=customerDestination(result.next);
      if(result.state==="link_continue") return redirect(result.authorization_url,[clear]);
      if(result.state==="linked") return redirect("/account/security?linked="+result.provider,[clear]);
      if(result.state.startsWith("account_")) return redirect("/account/security?oauth="+result.state,[clear]);
      if(result.state==="link_failed"||result.state==="link_cancelled"||result.state==="link_conflict"||result.state==="link_wrong_account") {
        return redirect("/account/security?oauth="+result.state,[clear]);
      }
      if(!("secret" in result)) {
        return redirect(withDestination("/login?oauth="+result.state,destination),[clear]);
      }
      if(result.state==="verify_email") return redirect(withDestination("/login?verify=1",destination),[cookie("qcw_provider",result.secret,900)]);
      if(result.state==="onboarding") return redirect(withDestination("/onboarding",destination),authResult(result));
      return redirect(destination??"/account",authResult(result));
    } catch {
      return redirect(withDestination("/login?oauth=failed",next),[clear]);
    }
  }
  if(method==="POST" && path==="/auth/otp/request") {
    csrf(req,"origin_only");
    const {email,purpose}=z.object({email:emailSchema,purpose:z.enum(["signin","recovery","recovery_status","link"]).optional()}).parse(await input(req));
    const otpPurpose=purpose??"signin";
    if(otpPurpose==="link") csrf(req,"session");
    const browser=browserKey(req);
    let identity:ReturnType<typeof pendingProvider>;
    try {
      if(otpPurpose==="signin"||otpPurpose==="link") identity=pendingProvider(getCookie(req,"qcw_provider"),email,browser);
    } catch (error) {
      if(!(error instanceof Problem)) throw error;
      return json({error:{code:error.code,message:error.message}},error.status,[cookie("qcw_provider","",0)]);
    }
    const initiatorId=otpPurpose==="link"?actorRequired(actor).id:undefined;
    const browserAge=getCookie(req,"qcw_browser")?2592000:3600;
    return json(await startOtp(email,browser,identity,otpPurpose,initiatorId),202,[cookie("qcw_browser",browser,browserAge)]);
  }
  if(method==="POST" && path==="/auth/otp/verify") {
    csrf(req,"origin_only");
    const {challenge_id,code}=z.object({challenge_id:idSchema,code:z.string().regex(/^\d{6}$/)}).parse(await input(req));
    const result=await verifyOtp(challenge_id,code,getCookie(req,"qcw_browser"));
    return json({state:result.state,kind:result.kind},200,authResult(result));
  }
  if(method==="POST" && path==="/auth/demo/switch") {
    csrf(req,"origin_only");
    const {email}=z.object({email:emailSchema}).parse(await input(req));
    const result=await demoSwitchAccount(email);
    const cookies=authResult(result);
    if(actor) cookies.push(cookie("qcw_browser","",0));
    return json({state:result.state,kind:result.kind},200,cookies);
  }
  if(method==="POST" && path==="/auth/reauth/start") {
    csrf(req);
    const browser=browserKey(req);
    const {email_id}=z.object({email_id:idSchema.optional()}).parse(await input(req));
    return json(await startCustomerReauth(actorRequired(actor),browser,email_id),202,[cookie("qcw_browser",browser,3600)]);
  }
  if(method==="POST" && path==="/auth/reauth/verify") {
    csrf(req);
    const {challenge_id,code}=z.object({challenge_id:idSchema,code:z.string().regex(/^\d{6}$/)}).parse(await input(req));
    return json(await verifyCustomerReauth(actorRequired(actor),hash(getCookie(req,"session")),challenge_id,code,getCookie(req,"qcw_browser")));
  }
  if(method==="POST" && path==="/auth/recovery/request") {
    csrf(req,"origin_only");
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const browser=browserKey(req);
    const body=z.object({
      challenge_id:idSchema,
      code:z.string().regex(/^\d{6}$/),
      previous_email:emailSchema,
      details:z.string().trim().min(4).max(2000),
    }).parse(await input(req));
    return json(await runOtpVerification(db=>idempotent(db,"recovery:"+hash(browser),key,body,
      ()=>requestAccountRecovery(db,browser,body))),201,[cookie("qcw_browser",browser,3600)]);
  }
  if(method==="POST" && path==="/auth/recovery/status") {
    csrf(req,"origin_only");
    const body=z.object({challenge_id:idSchema,code:z.string().regex(/^\d{6}$/)}).parse(await input(req));
    return json(await runOtpVerification(db=>readRecoveryProgress(db,getCookie(req,"qcw_browser"),body)));
  }
  if(method==="GET" && path==="/auth/recovery/status") {
    const requestId=idSchema.parse(url.searchParams.get("request_id"));
    const statusToken=z.string().min(16).max(128).parse(url.searchParams.get("token"));
    return json(await transaction(db=>readAccountRecoveryStatus(db,requestId,statusToken)));
  }
  if(method==="GET" && path==="/me/identities") {
    return json(await transaction(db=>listIdentities(db,actorRequired(actor),hash(getCookie(req,"session")))));
  }
  const linkIdentityRoute=path.match(/^\/me\/identities\/(google|microsoft)\/link$/);
  if(method==="POST" && linkIdentityRoute) {
    const provider=linkIdentityRoute[1] as "google"|"microsoft";
    const browser=browserKey(req);
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=z.union([z.object({challenge_id:idSchema,code:z.string().regex(/^\d{6}$/)}),z.strictObject({})]).parse(await input(req));
    const result=await runOtpVerification(db=>idempotent(db,a.id+":"+path,key,body,
      ()=>linkProviderIdentity(db,a,hash(getCookie(req,"session")),browser,provider,body)));
    return json(result,200,[cookie("qcw_browser",browser,3600)]);
  }
  const refreshIdentityRoute=path.match(/^\/me\/identities\/([a-f0-9-]{36})\/refresh-account$/i);
  if(method==="POST" && refreshIdentityRoute) {
    csrf(req);
    const actorForRefresh=actorRequired(actor);
    const identityId=idSchema.parse(refreshIdentityRoute[1]);
    const browser=browserKey(req);
    const result=await transaction(db=>startProviderAccountRefresh(db,actorForRefresh,hash(getCookie(req,"session")),browser,identityId));
    return json(result,200,[cookie("qcw_browser",browser,3600)]);
  }
  const removeIdentityRoute=path.match(/^\/me\/identities\/([a-f0-9-]{36})(\/removal-code)?$/i);
  if(method==="POST" && removeIdentityRoute?.[2]) {
    csrf(req);
    const {verification_email_id}=z.object({verification_email_id:idSchema.optional()}).parse(await input(req));
    const browser=browserKey(req);
    return json(await requestIdentityRemoval(actorRequired(actor),idSchema.parse(removeIdentityRoute[1]),hash(getCookie(req,"session")),browser,verification_email_id),
      202,[cookie("qcw_browser",browser,3600)]);
  }
  if(method==="DELETE" && removeIdentityRoute&&!removeIdentityRoute[2]) {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=z.strictObject({challenge_id:idSchema.optional(),code:z.string().regex(/^\d{6}$/).optional()})
      .refine(value=>Boolean(value.challenge_id)===Boolean(value.code)).parse(await input(req));
    return json(await runOtpVerification(db=>idempotent(db,a.id+":"+path,key,body,
      ()=>unlinkIdentity(db,a,idSchema.parse(removeIdentityRoute[1]),hash(getCookie(req,"session")),getCookie(req,"qcw_browser"),body))));
  }
  if(method==="POST" && path==="/me/backup-email/request") {
    csrf(req);
    const browser=browserKey(req);
    const {email}=z.object({email:emailSchema}).parse(await input(req));
    return json(await requestBackupEmail(actorRequired(actor),hash(getCookie(req,"session")),email,browser),202,[cookie("qcw_browser",browser,3600)]);
  }
  if(method==="POST" && path==="/me/backup-email/confirm") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=z.object({challenge_id:idSchema,code:z.string().regex(/^\d{6}$/)}).parse(await input(req));
    return json(await runOtpVerification(db=>idempotent(db,a.id+":"+path,key,body,
      ()=>confirmBackupEmail(db,a,hash(getCookie(req,"session")),getCookie(req,"qcw_browser"),body))));
  }
  if(method==="POST" && path==="/me/email-change/request") {
    csrf(req);
    const browser=browserKey(req);
    const {new_email,verification_email_id}=z.object({new_email:emailSchema,verification_email_id:idSchema.optional()}).parse(await input(req));
    return json(await requestEmailChange(actorRequired(actor),hash(getCookie(req,"session")),new_email,browser,verification_email_id),202,[cookie("qcw_browser",browser,3600)]);
  }
  if(method==="POST" && path==="/me/email-change/confirm") {
    const browser=getCookie(req,"qcw_browser");
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=z.object({
      current_challenge_id:idSchema.optional(),current_code:z.string().regex(/^\d{6}$/).optional(),
      new_challenge_id:idSchema,new_code:z.string().regex(/^\d{6}$/),
    }).refine(value=>Boolean(value.current_challenge_id)===Boolean(value.current_code)).parse(await input(req));
    return json(await runOtpVerification(db=>idempotent(db,a.id+":"+path,key,body,
      ()=>confirmEmailChange(db,a,hash(getCookie(req,"session")),browser,body))));
  }
  if(method==="GET" && path==="/me/sessions") {
    return json(await transaction(db=>listSessions(db,actorRequired(actor),hash(getCookie(req,"session")))));
  }
  const deleteSessionRoute=path.match(/^\/me\/sessions\/([a-f0-9-]{36})$/i);
  if(method==="DELETE" && deleteSessionRoute) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>revokeSession(db,a,idSchema.parse(deleteSessionRoute[1])));
  }
  if(method==="POST" && path==="/me/sessions/revoke-others") {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>revokeOtherSessions(db,a,hash(getCookie(req,"session"))));
  }
  if(method==="POST" && path==="/me/account/close") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=z.object({}).parse(await input(req));
    const res=await transaction(db=>idempotent(db,a.id+":"+path,key,data,()=>closeCustomerAccount(db,a,hash(getCookie(req,"session")))));
    return json(res,200,[cookie("session","",0),csrfCookie("",0)]);
  }
  const staffRecovery=path.match(/^\/staff\/account-recoveries\/([a-f0-9-]{36})\/(approve|reject|execute)$/i);
  if(method==="POST" && staffRecovery) {
    const reqId=idSchema.parse(staffRecovery[1]);
    const act=staffRecovery[2].toLowerCase() as "approve"|"reject"|"execute";
    if(act==="execute") {
      return extraWrite(req,path,actor,z.object({}),
        (db,a)=>executeAccountRecovery(db,a,reqId,hash(getCookie(req,"session"))));
    }
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(4).max(1000),emergency:z.boolean().optional()}),
      (db,a,b)=>decideAccountRecovery(db,a,reqId,act,b,hash(getCookie(req,"session"))));
  }
  const staffUserStatus=path.match(/^\/staff\/users\/([a-f0-9-]{36})\/status$/i);
  if(method==="POST" && staffUserStatus) {
    return extraWrite(req,path,actor,z.object({
      status:z.enum(["active","restricted","disabled"]),
      reason:z.string().trim().min(4).max(1000),
    }),(db,a,b)=>staffUpdateUserStatus(db,a,idSchema.parse(staffUserStatus[1]),b,hash(getCookie(req,"session")),
      async (lockedDb, admin, userId) => { await revokeStaffActiveLeases(lockedDb,admin,userId,"staff_security_disabled",true); }));
  }
  if(method==="POST" && path==="/staff/auth/login") {
    csrf(req,"origin_only");
    const credentials={email:emailSchema,password:z.string().min(1).max(256)};
    const data=z.union([
      z.strictObject({...credentials,otp:z.string().regex(/^\d{6}$/)}),
      z.strictObject({...credentials,recovery_code:z.string().trim().regex(/^[a-f0-9]{12}$/i)}),
    ]).parse(await input(req));
    const secret=await staffSignIn(data.email,data.password,"otp" in data?data.otp:{recovery_code:data.recovery_code});
    guard(secret,"LOGIN_FAILED","The staff credentials are invalid.",401);
    return json({state:"signed_in",kind:"staff"},200,[cookie("session",secret,43200),csrfCookie(csrfTokenFor(secret),43200),cookie("qcw_onboarding","",0),cookie("qcw_provider","",0)]);
  }
  if(method==="POST" && path==="/auth/logout") {
    csrf(req);
    const sid=getCookie(req,"session");
    if(sid) await pool.query("update sessions set revoked_at=now() where token_hash=$1",[hash(sid)]);
    return json({ok:true},200,[cookie("session","",0),cookie("qcw_onboarding","",0),cookie("qcw_provider","",0),cookie("qcw_browser","",0),csrfCookie("",0)]);
  }
  if(method==="POST" && path==="/webhooks/stripe") {
    const raw=await req.text();
    guard(raw.length<=500000,"BODY_TOO_LARGE","Webhook payload too large.",413);
    const ctx=await verifyStripeWithContext(raw,req.headers.get("stripe-signature")??"");
    const result=await transaction(db=>stripeEvent(db,ctx.event,ctx));
    // Rejected payment evidence must commit before returning its error response.
    if("rejection" in result) throw result.rejection;
    return json(result);
  }
  const stripeMerchantWebhook=path.match(/^\/webhooks\/stripe\/([a-z0-9_-]{2,60})$/i);
  if(method==="POST" && stripeMerchantWebhook) {
    const raw=await req.text();
    guard(raw.length<=500000,"BODY_TOO_LARGE","Webhook payload too large.",413);
    const ctx=await verifyStripeWithContext(raw,req.headers.get("stripe-signature")??"",stripeMerchantWebhook[1]);
    const result=await transaction(db=>stripeEvent(db,ctx.event,ctx));
    if("rejection" in result) throw result.rejection;
    return json(result);
  }
  if(method==="POST" && (path==="/webhooks/email/postmark" || path==="/webhooks/email/resend")) {
    const raw=await req.text();
    guard(raw.length<=500000,"BODY_TOO_LARGE","Webhook payload too large.",413);
    const receive=path.endsWith("/resend")?receiveResendWebhook:receivePostmarkWebhook;
    return json(await transaction(db=>receive(db,req,raw)));
  }
  if(path==="/webhooks/whatsapp") {
    if(method==="GET") {
      const challenge=await transaction(db=>verifyMetaWebhookChallenge(
        db,
        url.searchParams.get("hub.mode"),
        url.searchParams.get("hub.verify_token"),
        url.searchParams.get("hub.challenge"),
      ));
      return new Response(challenge,{status:200,headers:{"content-type":"text/plain; charset=utf-8"}});
    }
    if(method==="POST") {
      const raw=await req.text();
      guard(raw.length<=500000,"BODY_TOO_LARGE","Webhook payload too large.",413);
      return json(await transaction(db=>receiveMetaWhatsAppWebhook(db,req,raw)));
    }
  }
  const callback=path.match(/^\/webhooks\/tracking\/kuaidi100\/([a-f0-9]{64})$/);
  if(method==="POST" && callback) {
    const raw=await req.text();
    guard(raw.length<=500000,"BODY_TOO_LARGE","Callback too large.",413);
    return json(await transaction(db=>providerCallback(db,callback[1],raw)));
  }
  if(method==="GET" && path==="/me") {
    const current=actorRequired(actor);
    return json({actor:current,...(current.kind==="customer"?{profile:await customerPreferences(pool,current)}:{})});
  }
  if(method==="GET" && path==="/me/desk") {
    const charge=idSchema.nullable().parse(url.searchParams.get("charge"));
    const page=z.coerce.number().int().min(1).max(10000).optional();
    const chargePage=page.parse(url.searchParams.get("charge_page")??undefined);
    const refundPage=page.parse(url.searchParams.get("refund_page")??undefined);
    return json(await transaction(db=>customerDesk(db,actorRequired(actor),url.searchParams.get("include_items")!=="0",charge,
      url.searchParams.get("include_activity")!=="0",chargePage,refundPage)));
  }
  if(method==="GET" && path==="/me/email-delivery-status") return json(await transaction(db=>customerEmailDeliveryStatus(db,actorRequired(actor))));
  if(method==="GET" && path==="/me/privacy/export") return json(await transaction(db=>exportCustomerPrivacyData(db,actorRequired(actor))));
  if(method==="POST" && path==="/me/privacy/requests")
    return extraWrite(req,path,actor,staffSchemas.privacyRequest,(db,a,b)=>requestCustomerPrivacyAction(db,a,b,hash(getCookie(req,"session")??"")),201);
  if(method==="GET"&&path==="/me/notifications") {
    const unread=z.enum(["1","0"]).nullable().parse(url.searchParams.get("unread"))==="1";
    const before=idSchema.nullable().parse(url.searchParams.get("before"));
    const category=notificationCategory.parse(url.searchParams.get("category")??"all");
    return json(await transaction(db=>customerNotifications(db,actorRequired(actor),unread,before,undefined,category)));
  }
  const customerNoticeDetail=path.match(/^\/me\/notifications\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&customerNoticeDetail) {
    return json(await transaction(db=>getCustomerNotificationDetail(db,actorRequired(actor),idSchema.parse(customerNoticeDetail[1]))));
  }
  const readNotice=path.match(/^\/me\/notifications\/([a-f0-9-]{36})\/read$/i);
  if(method==="POST"&&readNotice)return extraWrite(req,path,actor,z.object({}).strict(),
    (db,a)=>markNotificationRead(db,a,idSchema.parse(readNotice[1])));
  if(method==="POST"&&path==="/me/notifications/read-all")return extraWrite(req,path,actor,z.object({}).strict(),
    (db,a)=>markAllNotificationsRead(db,a));
  if(path==="/me/whatsapp") {
    if(method==="GET") return json(await transaction(db=>getCustomerWhatsAppProfile(db,actorRequired(actor))));
    if(method==="PUT") return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>upsertCustomerWhatsAppContact(db,a,b));
  }
  if(method==="POST" && path==="/me/whatsapp/consent") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>updateCustomerWhatsAppConsent(db,a,b));
  }
  if(method==="GET" && path==="/actions") {
    const page=z.coerce.number().int().min(1).max(10000).optional().parse(url.searchParams.get("page")??undefined);
    return json(await transaction(db=>customerActions(db,actorRequired(actor),page)));
  }
  const caseRoute=path.match(/^\/cases\/([a-f0-9-]{36})(\/messages)?$/i);
  if(caseRoute&&method==="GET"&&!caseRoute[2]) {
    const customer=actorRequired(actor);organization(customer);
    const order=z.string().regex(/^QW-?[A-Z0-9]{4,16}$/).nullable().parse(url.searchParams.get("order"));
    return json(await transaction(db=>caseDetail(db,customer,idSchema.parse(caseRoute[1]),order)));
  }
  if(caseRoute&&method==="POST"&&caseRoute[2]&&req.headers.get("content-type")?.startsWith("multipart/form-data")) {
    csrf(req);
    const customer=actorRequired(actor);organization(customer);
    const id=idSchema.parse(caseRoute[1]),key=idSchema.parse(req.headers.get("idempotency-key"));
    const {form,photos}=await supportPhotosForm(req);
    const input=customerTicketMessage.parse({revision:Number(form.get("revision")),body:form.get("body")});
    return json(await transaction(db=>idempotent(db,customer.id+":"+path,key,{...input,photo:hash(Buffer.concat(photos))},
      ()=>replyToCase(db,customer,id,input,photos))));
  }
  if(caseRoute&&method==="POST"&&caseRoute[2]) return extraWrite(req,path,actor,customerTicketMessage,
    (db,a,b)=>replyToCase(db,a,idSchema.parse(caseRoute[1]),b));
  if(method==="GET"&&path==="/staff/tickets") {
    const state=z.enum(["open","waiting_customer","waiting_internal","resolved","closed"]).nullable().parse(url.searchParams.get("state"));
    const reference=z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z][A-Z0-9-]{1,63}$/)).nullable().parse(url.searchParams.get("reference"));
    const category=z.string().trim().min(2).max(60).nullable().parse(url.searchParams.get("category")||null);
    const assignee=z.string().trim().min(2).max(60).nullable().parse(url.searchParams.get("assignee")||null);
    return json(await transaction(db=>staffTicketQueue(db,actorRequired(actor),state,reference,category,assignee)));
  }
  const ticketRoute=path.match(/^\/staff\/tickets\/([a-f0-9-]{36})(\/events)?$/i);
  if(ticketRoute&&method==="GET"&&!ticketRoute[2]) {
    const staff=actorRequired(actor);role(staff,...staffAccess.orders);
    return json(await transaction(db=>caseDetail(db,staff,idSchema.parse(ticketRoute[1]),null)));
  }
  if(ticketRoute&&method==="POST"&&ticketRoute[2]) return extraWrite(req,path,actor,staffTicketEvent,
    (db,a,b)=>writeStaffTicket(db,a,idSchema.parse(ticketRoute[1]),b));

  // PKG-10 Wave 69 (TASK-232 · E586–E591) Three-Pane Async Support Center, Translation & Collaborations
  if(method==="GET"&&path==="/me/support/overview") {
    return json(await transaction(db=>getCustomerSupportOverview(db,actorRequired(actor),Object.fromEntries(url.searchParams))));
  }
  if(method==="POST"&&path==="/me/support/cases") {
    if(req.headers.get("content-type")?.startsWith("multipart/form-data")) {
      csrf(req);
      const customer=actorRequired(actor);organization(customer);
      const key=idSchema.parse(req.headers.get("idempotency-key"));
      const {form,photos}=await supportPhotosForm(req);
      const rawBody={
        subject:form.get("subject"),
        message:form.get("message"),
        taxonomy_code:form.get("taxonomy_code")||undefined,
        category:form.get("category")||undefined,
        order_id:form.get("order_id")||undefined,
        parcel_id:form.get("parcel_id")||undefined,
        item_id:form.get("item_id")||undefined,
        shipment_id:form.get("shipment_id")||undefined,
        report_id:form.get("report_id")||undefined,
        affected_release_id:form.get("affected_release_id")||undefined,
        report_review_intent:form.get("report_review_intent")||undefined,
        statement_id:form.get("statement_id")||undefined,
      };
      const parsed=createCustomerSupportCaseSchema.parse(rawBody);
      return json(await transaction(db=>idempotent(db,customer.id+":"+path,key,{...parsed,photo:hash(Buffer.concat(photos))},
        ()=>createCustomerSupportCase(db,customer,parsed,photos))),201);
    }
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createCustomerSupportCase(db,a,b,[]),201);
  }
  const caseConfirmReopenRoute=path.match(/^\/cases\/([a-f0-9-]{36})\/confirm-or-reopen$/i);
  if(method==="POST"&&caseConfirmReopenRoute) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>customerConfirmOrReopenCase(db,a,idSchema.parse(caseConfirmReopenRoute[1]),b));
  }
  if(method==="GET"&&path==="/staff/support/overview") {
    return json(await transaction(db=>getStaffSupportOverview(db,actorRequired(actor))));
  }
  if(method==="GET"&&path==="/staff/support/queue") {
    return json(await transaction(db=>searchStaffSupportQueue(db,actorRequired(actor),Object.fromEntries(url.searchParams))));
  }
  if(method==="POST"&&path==="/staff/support/tickets") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>proactiveCreateStaffTicket(db,a,b),201);
  }
  if(method==="POST"&&path==="/staff/support/tickets/batch-assign") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>batchAssignStaffTickets(db,a,b));
  }
  if(method==="GET"&&path==="/staff/support/config") {
    return json(await transaction(db=>listSupportCategoriesAndTemplates(db,actorRequired(actor))));
  }
  if(method==="POST"&&path==="/staff/support/categories") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>upsertSupportCategory(db,a,b),201);
  }
  if(method==="POST"&&path==="/staff/support/quick-replies") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>upsertSupportQuickReply(db,a,b),201);
  }
  const supportTicketDetail=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&supportTicketDetail) {
    return json(await transaction(db=>getStaffTicketWorkbenchDetail(db,actorRequired(actor),idSchema.parse(supportTicketDetail[1]))));
  }
  const supportTicketMeta=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/metadata$/i);
  if(method==="PATCH"&&supportTicketMeta) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>updateTicketGovernanceMetadata(db,a,idSchema.parse(supportTicketMeta[1]),b));
  }
  const supportTicketDraft=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/draft$/i);
  if(method==="PUT"&&supportTicketDraft) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>saveStaffTicketDraft(db,a,idSchema.parse(supportTicketDraft[1]),b));
  }
  const supportFiles=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/(reply-translated|internal-note)$/i);
  if(method==="POST"&&supportFiles&&req.headers.get("content-type")?.startsWith("multipart/form-data")) {
    csrf(req);
    const staff=actorRequired(actor);
    role(staff,...staffAccess.orders);
    const id=idSchema.parse(supportFiles[1]),key=idSchema.parse(req.headers.get("idempotency-key"));
    const internal=supportFiles[2]==="internal-note";
    const max=25_000_000;
    guard(req.body && Number(req.headers.get("content-length") || 0)<=max,"BODY_TOO_LARGE","Attachments exceed 25 MB.",413);
    const reader=req.body.getReader();
    const chunks:Buffer[]=[];
    let size=0;
    try {
      for (;;) {
        const {done,value}=await reader.read();
        if(done) break;
        size+=value.byteLength;
        if(size>max) {
          await reader.cancel();
          throw new Problem("BODY_TOO_LARGE","Attachments exceed 25 MB.",413);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {reader.releaseLock();}
    const bounded=new Request(req.url,{method:"POST",headers:{"content-type":req.headers.get("content-type")!},body:Buffer.concat(chunks)});
    const {form,photos}=await supportPhotosForm(bounded);
    const payload=internal ? {kind:"internal_note",revision:Number(form.get("revision")),body:form.get("body")} : {
      revision:Number(form.get("revision")),source_body:form.get("source_body"),target_locale:form.get("target_locale"),
      translated_body:form.get("translated_body")||undefined,confirm_high_risk:form.get("confirm_high_risk")==="true",
      review_result:form.get("review_result")==="true",
      reply_by:form.get("reply_by")||undefined,quick_reply_code:form.get("quick_reply_code")||undefined,
      quick_reply_version:form.get("quick_reply_version") ? Number(form.get("quick_reply_version")) : undefined,
    };
    return json(await transaction(db=>idempotent(db,staff.id+":"+path,key,{payload,photos:photos.map(bytes=>hash(bytes))},
      async()=>internal ? writeStaffTicket(db,staff,id,staffTicketEvent.parse(payload),photos)
        : sendTranslatedStaffPublicReply(db,staff,id,payload,photos))),internal ? 200 : 201);
  }
  const supportTicketReply=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/reply-translated$/i);
  if(method==="POST"&&supportTicketReply) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>sendTranslatedStaffPublicReply(db,a,idSchema.parse(supportTicketReply[1]),b),201);
  }
  const supportEventTranslate=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/events\/([a-f0-9-]{36})\/translate$/i);
  if(method==="POST"&&supportEventTranslate) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>translateTicketEventMessage(db,a,idSchema.parse(supportEventTranslate[1]),idSchema.parse(supportEventTranslate[2]),b));
  }
  const supportDraftTranslate=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/translate-draft$/i);
  if(method==="POST"&&supportDraftTranslate) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>translateStaffTicketDraft(db,a,idSchema.parse(supportDraftTranslate[1]),b));
  }
  const supportTicketCollab=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/collaborations$/i);
  if(method==="POST"&&supportTicketCollab) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createTicketCollaborationAction(db,a,idSchema.parse(supportTicketCollab[1]),b),201);
  }
  const supportCollabComplete=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/collaborations\/([a-f0-9-]{36})\/complete$/i);
  if(method==="POST"&&supportCollabComplete) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>completeTicketCollaboration(db,a,idSchema.parse(supportCollabComplete[1]),idSchema.parse(supportCollabComplete[2]),b));
  }
  const supportTicketMerge=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/merge$/i);
  if(method==="POST"&&supportTicketMerge) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mergeDuplicateTickets(db,a,idSchema.parse(supportTicketMerge[1]),b));
  }
  const supportTicketReopen=path.match(/^\/staff\/support\/tickets\/([a-f0-9-]{36})\/reopen$/i);
  if(method==="POST"&&supportTicketReopen) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>reopenClosedTicket(db,a,idSchema.parse(supportTicketReopen[1]),b));
  }
  if(method==="GET" && path==="/me/receiving-address") {
    const a=actorRequired(actor);organization(a);
    const {receiving}=await import("./auth");
    return json(await transaction(db=>receiving(db,a.id)));
  }
  if(method==="GET" && path==="/staff/desk") return json(await transaction(db=>warehouseDesk(db,actorRequired(actor))));
  if(method==="GET"&&path==="/staff/reports") {
    const order=z.string().regex(/^QW-?[A-Z0-9]{4,16}$/).nullable().parse(url.searchParams.get("order"));
    return json(await transaction(db=>reportDesk(db,actorRequired(actor),order)));
  }
  const candidateRoute=path.match(/^\/staff\/reports\/([a-f0-9-]{36})\/(prepare-candidate|candidate-pdf)$/i);
  if(candidateRoute && method==="POST" && candidateRoute[2]==="prepare-candidate") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=z.object({revision:revSchema}).strict().parse(await input(req));
    return json(await runIdempotentExternal(a.id+":"+path,key,body,
      ()=>prepareReportCandidate(a,idSchema.parse(candidateRoute[1]),body.revision)));
  }
  if(candidateRoute && method==="GET" && candidateRoute[2]==="candidate-pdf") {
    const rev=z.coerce.number().int().positive().parse(url.searchParams.get("revision"));
    const response=binary(await transaction(db=>readReportCandidate(db,actorRequired(actor),idSchema.parse(candidateRoute[1]),rev)));
    response.headers.set("Content-Disposition",'inline; filename="review-candidate.pdf"');
    response.headers.set("Cache-Control","private, no-store");
    return response;
  }
  const revisionRoute=path.match(/^\/staff\/reports\/([a-f0-9-]{36})(?:\/(amend|submit-revision))?$/i);
  if(revisionRoute) {
    const id=idSchema.parse(revisionRoute[1]);
    if(method==="GET"&&!revisionRoute[2])return json(await transaction(db=>staffReport(db,actorRequired(actor),id)));
  }
  const batchDetail=path.match(/^\/staff\/dispatch-batches\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&batchDetail) return json(await transaction(db=>warehouseDispatchBatch(db,actorRequired(actor),idSchema.parse(batchDetail[1]))));
  if(method==="GET"&&path==="/staff/dispatch-batches") {
    const state=z.enum(dispatchQueueStates).parse(url.searchParams.get("state"));
    const raw=url.searchParams.get("reference")?.trim();
    const reference=raw?idSchema.safeParse(raw).success?raw.toLowerCase():waybill(raw):null;
    return json(await transaction(db=>warehouseDispatchQueue(db,actorRequired(actor),state,reference)));
  }
  if(method==="GET" && path==="/staff/storage") {
    const item=z.string().trim().max(64).optional().parse(url.searchParams.get("item")||undefined);
    const location=z.string().trim().max(64).optional().parse(url.searchParams.get("location")||undefined);
    const staff=z.string().trim().max(64).optional().parse(url.searchParams.get("staff")||undefined);
    const action=z.string().trim().max(40).optional().parse(url.searchParams.get("action")||undefined);
    const days=z.coerce.number().int().min(1).max(365).optional().parse(url.searchParams.get("days")||undefined);
    return json(await transaction(db=>storageMovementDesk(db,actorRequired(actor),{item,location,staff,action,days})));
  }
  if(path==="/staff/admin/storage/locations") {
    if(method==="GET") return json(await transaction(db=>locationMaster(db,actorRequired(actor))));
    if(method==="POST") return extraWrite(req,path,actor,locationBatchSchema,createLocations);
  }
  const locationState=path.match(/^\/staff\/admin\/storage\/locations\/([a-f0-9-]{36})\/state$/i);
  if(method==="POST"&&locationState) return extraWrite(req,path,actor,z.object({active:z.boolean()}),
    (db,a,b)=>setLocationActive(db,a,idSchema.parse(locationState[1]),b.active));
  const locationDetail=path.match(/^\/staff\/admin\/storage\/locations\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&locationDetail) return json(await transaction(db=>adminStorageLocationDetail(db,actorRequired(actor),idSchema.parse(locationDetail[1]))));
  if(method==="GET" && path==="/staff/admin/payments") {
    const filters=adminPaymentListFilters.parse(Object.fromEntries([...url.searchParams].filter(([,v])=>v!=="")));
    return json(await transaction(db=>adminPaymentsList(db,actorRequired(actor),filters)));
  }
  const adminPaymentRoute=path.match(/^\/staff\/admin\/payments\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&adminPaymentRoute) return json(await transaction(db=>adminPaymentDetail(db,actorRequired(actor),idSchema.parse(adminPaymentRoute[1]))));
  if(method==="GET" && path==="/staff/admin/refunds") {
    const filters=adminRefundListFilters.parse(Object.fromEntries([...url.searchParams].filter(([,v])=>v!=="")));
    return json(await transaction(db=>adminRefundsList(db,actorRequired(actor),filters)));
  }
  const adminRefundRoute=path.match(/^\/staff\/admin\/refunds\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&adminRefundRoute) return json(await transaction(db=>adminRefundDetail(db,actorRequired(actor),idSchema.parse(adminRefundRoute[1]))));
  const adminRefundDecide=path.match(/^\/staff\/(?:admin\/)?refunds\/([a-f0-9-]{36})\/(approve|reject)$/i);
  if(method==="POST"&&adminRefundDecide) {
    const refundId=idSchema.parse(adminRefundDecide[1]);
    const action=adminRefundDecide[2].toLowerCase();
    if(action==="reject") {
      return extraWrite(req,path,actor,z.object({revision:revSchema,reason:z.string().trim().min(4).max(1000)}).strict(),
        (db,a,b)=>refundReject(db,a,refundId,b.revision,b.reason,hash(getCookie(req,"session"))));
    }
    if(path.startsWith("/staff/admin/refunds/")) {
      return extraWrite(req,path,actor,z.object({revision:revSchema,reason:z.string().trim().max(1000).optional(),note:z.string().trim().max(1000).optional()}).strict(),
        (db,a,b)=>refundApprove(db,a,refundId,b.revision,hash(getCookie(req,"session")),b.reason??b.note),202);
    }
  }
  if(method==="GET" && path==="/staff/admin/customers") {
    const filters=adminCustomerFilters.parse(Object.fromEntries([...url.searchParams].filter(([,v])=>v!=="")));
    return json(await transaction(db=>adminCustomersList(db,actorRequired(actor),filters)));
  }
  const adminCustomerRoute=path.match(/^\/staff\/admin\/customers\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&adminCustomerRoute) return json(await transaction(db=>adminCustomerDetail(db,actorRequired(actor),idSchema.parse(adminCustomerRoute[1]))));
  if(method==="GET" && path==="/staff/admin/inspections") {
    const q=url.searchParams.get("q")?.trim()||"";
    const state=url.searchParams.get("state")?.trim()||"";
    return json(await transaction(db=>adminInspectionsOverview(db,actorRequired(actor),{q,state})));
  }
  const adminInspectionTaskRoute=path.match(/^\/staff\/admin\/inspections\/tasks\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&adminInspectionTaskRoute) return json(await transaction(db=>adminInspectionTaskDetail(db,actorRequired(actor),idSchema.parse(adminInspectionTaskRoute[1]))));
  if(method==="GET" && path==="/staff/admin/dispositions-overview") {
    return json(await transaction(db=>adminDispositionsOverview(db,actorRequired(actor))));
  }
  const adminIncidentRoute=path.match(/^\/staff\/admin\/incidents\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&adminIncidentRoute) return json(await transaction(db=>adminIncidentDetail(db,actorRequired(actor),idSchema.parse(adminIncidentRoute[1]))));
  const adminDispositionReviewRoute=path.match(/^\/staff\/admin\/dispositions\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&adminDispositionReviewRoute)
    return privateJson(await transaction(db=>adminDispositionReview(db,actorRequired(actor),idSchema.parse(adminDispositionReviewRoute[1]))));
  const adminDisposalRoute=path.match(/^\/staff\/admin\/disposals\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&adminDisposalRoute) return json(await transaction(db=>adminDisposalDetail(db,actorRequired(actor),idSchema.parse(adminDisposalRoute[1]))));
  if(method==="GET" && path==="/staff/items/by-code") {
    const code=z.string().trim().min(1).max(100).parse(url.searchParams.get("code"));
    return json(await transaction(db=>warehouseItem(db,actorRequired(actor),code)));
  }
  const packageDetail=path.match(/^\/staff\/packages\/([a-f0-9-]{36})$/i);
  if(method==="GET" && packageDetail) return json(await transaction(db=>warehousePackage(db,actorRequired(actor),idSchema.parse(packageDetail[1]))));
  const packageCode=path.match(/^\/staff\/packages\/by-code\/(P(?:\d{5,8}|-[A-Z0-9-]{1,64}))$/);
  if(method==="GET"&&packageCode) return json(await transaction(db=>warehousePackage(db,actorRequired(actor),packageCode[1],true)));
  if(method==="GET" && path==="/staff/admin/templates")
    return privateJson(await transaction(db=>inspectionTemplateList(db,actorRequired(actor))));
  const inspectionTplReview=path.match(/^\/staff\/admin\/templates\/([a-f0-9-]{36})$/i);
  if(method==="GET" && inspectionTplReview)
    return privateJson(await transaction(db=>inspectionTemplateReview(db,actorRequired(actor),idSchema.parse(inspectionTplReview[1]))));
  if(method==="GET" && path==="/staff/admin/desk") return json(await transaction(db=>adminDesk(db,actorRequired(actor))));
  if(method==="GET" && path==="/staff/admin/system-health") return json(await transaction(db=>systemHealthAndBackupCheck(db,actorRequired(actor))));
  if(method==="POST" && path==="/staff/admin/recovery-runs")
    return extraWrite(req,path,actor,staffSchemas.recoveryDrill,recordRecoveryDrill,201);
  if(method==="GET"&&path==="/staff/audit") {
    const filters=auditFilters.parse(Object.fromEntries([...url.searchParams].filter(([,value])=>value!=="")));
    return json(await transaction(db=>readAudit(db,actorRequired(actor),filters)));
  }
  if(method==="GET"&&path==="/staff/admin/jobs") return json(await transaction(db=>failedJobs(db,actorRequired(actor))));
  if(method==="GET"&&path==="/staff/admin/jobs/overview") {
    return json(await transaction(db=>getWorkerOperationsOverview(db,actorRequired(actor))));
  }
  const retryJob=path.match(/^\/staff\/admin\/jobs\/([0-9]+)\/retry$/);
  if(method==="POST"&&retryJob) {
    const id=z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n).parse(retryJob[1]);
    return extraWrite(req,path,actor,z.object({attempts:z.number().int().positive(),reason:z.string().trim().min(4).max(1000)}).strict(),
      (db,a,b)=>retryFailedJob(db,a,id,b.attempts,b.reason,hash(getCookie(req,"session"))));
  }
  const cancelJob=path.match(/^\/staff\/admin\/jobs\/([0-9]+)\/cancel$/);
  if(method==="POST"&&cancelJob) {
    const id=z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n).parse(cancelJob[1]);
    return extraWrite(req,path,actor,z.object({
      reason:z.string().trim().min(4).max(1000),
      expected_attempts:z.number().int().min(0).optional(),
    }).strict(),
      (db,a,b)=>cancelOutboxJob(db,a,id,b.reason,hash(getCookie(req,"session")),b.expected_attempts));
  }
  const reconcileUnknownJob=path.match(/^\/staff\/admin\/jobs\/([0-9]+)\/reconcile-unknown$/);
  if(method==="POST"&&reconcileUnknownJob) {
    const id=z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n).parse(reconcileUnknownJob[1]);
    return extraWrite(req,path,actor,z.object({
      external_status:z.enum(["confirmed_applied","confirmed_not_sent","still_unknown"]),
      operator_approved_replay:z.boolean().optional(),
      evidence_note:z.string().trim().min(4).max(1000),
    }).strict(),
      (db,a,b)=>reconcileUnknownOutcomeOutboxJob(db,a,id,b,hash(getCookie(req,"session"))));
  }
  const schedPause=path.match(/^\/staff\/admin\/jobs\/schedules\/([a-z0-9_]+)\/pause$/i);
  if(method==="POST"&&schedPause) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(500)}).strict(),
      (db,a,b)=>pauseScheduledJob(db,a,schedPause[1],b.reason,hash(getCookie(req,"session"))));
  }
  const schedResume=path.match(/^\/staff\/admin\/jobs\/schedules\/([a-z0-9_]+)\/resume$/i);
  if(method==="POST"&&schedResume) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(500).optional()}).strict(),
      (db,a,b)=>resumeScheduledJob(db,a,schedResume[1],b.reason??"Resumed by operator",hash(getCookie(req,"session"))));
  }
  const schedRunNow=path.match(/^\/staff\/admin\/jobs\/schedules\/([a-z0-9_]+)\/run-now$/i);
  if(method==="POST"&&schedRunNow) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(500).optional()}).strict(),
      async (_db,a,b)=>triggerScheduledJobNow(a,schedRunNow[1],b.reason??"Manual trigger",hash(getCookie(req,"session"))));
  }
  if(method==="GET"&&path==="/staff/admin/email-deliveries") {
    const state=url.searchParams.get("state")?.trim()||null;
    return json(await transaction(db=>staffEmailDeliveries(db,actorRequired(actor),state)));
  }
  const retryEmail=path.match(/^\/staff\/admin\/email-deliveries\/([a-f0-9-]{36})\/retry$/i);
  if(method==="POST"&&retryEmail) {
    const id=idSchema.parse(retryEmail[1]);
    return extraWrite(req,path,actor,z.object({attempt:z.number().int().positive(),reason:z.string().trim().min(4).max(1000)}).strict(),
      (db,a,b)=>retryEmailDelivery(db,a,id,b.attempt,b.reason,hash(getCookie(req,"session"))));
  }
  if(method==="GET"&&path==="/staff/orders") {
    const filters=staffOrderFilters.parse(Object.fromEntries([...url.searchParams].filter(([,value])=>value!=="")));
    return json(await transaction(db=>searchStaffOrders(db,actorRequired(actor),filters)));
  }
  const staffOrder=path.match(/^\/staff\/orders\/by-number\/(QW-?[A-Z0-9]{4,16})$/);
  if(method==="GET"&&staffOrder) return json(await transaction(db=>staffOrderDetail(db,actorRequired(actor),staffOrder[1])));
  const refundOptions=path.match(/^\/staff\/orders\/by-number\/(QW-?[A-Z0-9]{4,16})\/refund-options$/);
  if(method==="GET"&&refundOptions) return json(await transaction(db=>orderRefundPayments(db,actorRequired(actor),refundOptions[1])));
  if(method==="GET" && path==="/staff/tracking") return json({rows:await transaction(db=>trackingAdmin(db,actorRequired(actor)))});
  const staffTrackingDetail=path.match(/^\/staff\/tracking\/([a-f0-9-]{36})$/i);
  if(method==="GET" && staffTrackingDetail) {
    const rows=await transaction(db=>trackingAdmin(db,actorRequired(actor),idSchema.parse(staffTrackingDetail[1])));
    guard(rows.length===1,"NOT_FOUND","Waybill record is unavailable.",404);
    return privateJson({rows});
  }
  if(method==="GET" && path==="/staff/tracking/monitor") return json(await transaction(db=>trackingMonitor(db,actorRequired(actor))));
  if(method==="GET" && path==="/staff/disposals") return json(await transaction(db=>listOverdueAndRestrictedQueue(db,actorRequired(actor))));
  const byNo=path.match(/^\/orders\/by-number\/(QW-?[A-Z0-9]{4,16})$/);
  if(method==="GET" && byNo) return json(await transaction(db=>readOrderByPublicNumber(db,actorRequired(actor),byNo[1])));
  const order=path.match(/^\/orders\/([a-f0-9-]{36})$/i);
  if(method==="GET" && order) return json(await transaction(db=>orderDetail(db,actorRequired(actor),idSchema.parse(order[1]))));
  const scopes=path.match(/^\/orders\/([a-f0-9-]{36})\/scope-revisions$/i);
  if(method==="GET"&&scopes)return json(await transaction(db=>scopeReview(db,actorRequired(actor),idSchema.parse(scopes[1]))));
  const fulfillment=path.match(/^\/orders\/([a-f0-9-]{36})\/(quotes|shipments)\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&fulfillment) return json(await transaction(db=>orderFulfillmentRecord(db,actorRequired(actor),
    idSchema.parse(fulfillment[1]),fulfillment[2].toLowerCase() as "quotes"|"shipments",idSchema.parse(fulfillment[3]))));
  const fulfillmentQuote=path.match(/^\/quotes\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&fulfillmentQuote) return json(await transaction(db=>customerFulfillmentQuote(db,actorRequired(actor),idSchema.parse(fulfillmentQuote[1]))));
  const customerShipmentRoute=path.match(/^\/shipments\/([a-f0-9-]{36})$/i);
  if(method==="GET"&&customerShipmentRoute) return json(await transaction(db=>customerShipment(db,actorRequired(actor),idSchema.parse(customerShipmentRoute[1]))));
  if(method==="GET" && path==="/staff/inspection-tasks/lookup") {
    const code=z.string().trim().min(1).max(100).parse(url.searchParams.get("code"));
    const orderId=idSchema.nullable().parse(url.searchParams.get("order_id"));
    return json(await transaction(db=>findInspectionTaskByScan(db,actorRequired(actor),{code,order_id:orderId})));
  }
  const orderInspectIndex=path.match(/^\/staff\/orders\/([a-f0-9-]{36}|QW-?[A-Z0-9]{4,16})\/inspection$/i);
  if(method==="GET" && orderInspectIndex) return json(await transaction(db=>getOrderInspectionWorkbenchIndex(db,actorRequired(actor),orderInspectIndex[1])));
  const task=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})$/i);
  if(method==="GET" && task) return json(await transaction(db=>taskDetail(db,actorRequired(actor),idSchema.parse(task[1]))));
  const scopeRecovery=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/paid-scope-recovery$/i);
  if(method==="GET" && scopeRecovery) return json(await transaction(db=>getPaidScopeRecovery(db,actorRequired(actor),idSchema.parse(scopeRecovery[1]))));
  if(method==="POST" && scopeRecovery) return extraWrite(req,path,actor,paidScopeRecoverySchema,
    (db,a,b)=>writePaidScopeRecovery(db,a,idSchema.parse(scopeRecovery[1]),b,hash(getCookie(req,"session"))),201);
  const taskAutosave=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/autosave$/i);
  if(method==="POST" && taskAutosave) return extraWrite(req,path,actor,autosaveWorkbenchSchema,
    (db,a,b)=>autosaveWorkbenchMeasurements(db,a,idSchema.parse(taskAutosave[1]),b));
  const taskPreset=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/camera-preset$/i);
  if(method==="POST" && taskPreset) return extraWrite(req,path,actor,selectCameraPresetSchema,
    (db,a,b)=>selectTaskCameraPreset(db,a,idSchema.parse(taskPreset[1]),b));
  const taskResultTranslate=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/results\/([a-f0-9-]{36})\/translate$/i);
  if(method==="POST" && taskResultTranslate) return extraWrite(req,path,actor,translateFindingNoteSchema,
    (db,a,b)=>translateInspectionFindingNote(db,a,idSchema.parse(taskResultTranslate[1]),idSchema.parse(taskResultTranslate[2]),b));
  const taskExceptions=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/exceptions$/i);
  if(method==="POST" && taskExceptions) return extraWrite(req,path,actor,reportExceptionSchema,
    (db,a,b)=>reportTaskWorkbenchException(db,a,idSchema.parse(taskExceptions[1]),b),201);
  const taskExceptionResolve=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/exceptions\/([a-f0-9-]{36})\/resolve$/i);
  if(method==="POST" && taskExceptionResolve) return extraWrite(req,path,actor,resolveExceptionSchema,
    (db,a,b)=>resolveTaskWorkbenchException(db,a,idSchema.parse(taskExceptionResolve[1]),idSchema.parse(taskExceptionResolve[2]),b));
  if(method==="GET" && path==="/staff/compare/queue") {
    return json(await transaction(db=>listComparisonAndGoldenQueue(db,actorRequired(actor))));
  }
  const taskCompare=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/compare$/i);
  if(method==="GET" && taskCompare) {
    return json(await transaction(db=>getComparisonDesk(db,actorRequired(actor),idSchema.parse(taskCompare[1]))));
  }
  const taskCompareAssess=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/compare\/assessment$/i);
  if(method==="POST" && taskCompareAssess) {
    return extraWrite(req,path,actor,saveComparisonAssessmentSchema,
      (db,a,b)=>saveComparisonAssessment(db,a,idSchema.parse(taskCompareAssess[1]),b));
  }
  const taskCompareEv=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/compare\/evidence$/i);
  if(method==="POST" && taskCompareEv) {
    return extraWrite(req,path,actor,recordSideBySideEvidenceSchema,
      (db,a,b)=>recordSideBySideEvidence(db,a,idSchema.parse(taskCompareEv[1]),b),201);
  }
  if(method==="POST" && path==="/staff/golden-samples/candidates") {
    return extraWrite(req,path,actor,proposeGoldenCandidateSchema,
      (db,a,b)=>proposeGoldenBenchmarkCandidate(db,a,b),201);
  }
  const goldenQaApprove=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})\/qa-approve$/i);
  if(method==="POST" && goldenQaApprove) {
    return extraWrite(req,path,actor,z.object({}).passthrough(),
      (db,a,b)=>approveGoldenBenchmarkCandidate(db,a,idSchema.parse(goldenQaApprove[1]),b));
  }
  if(method==="POST" && path==="/staff/golden-samples/seal") {
    return extraWrite(req,path,actor,sealGoldenBenchmarkSchema,
      (db,a,b)=>sealGoldenBenchmarkToVault(db,a,b));
  }
  const goldenCallout=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})\/callout$/i);
  if(method==="POST" && goldenCallout) {
    return extraWrite(req,path,actor,calloutGoldenSchema,
      (db,a,b)=>calloutGoldenBenchmarkForTask(db,a,idSchema.parse(goldenCallout[1]),b));
  }
  const goldenReseal=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})\/reseal$/i);
  if(method==="POST" && goldenReseal) {
    return extraWrite(req,path,actor,resealGoldenSchema,
      (db,a,b)=>resealGoldenBenchmarkToVault(db,a,idSchema.parse(goldenReseal[1]),b));
  }
  if(method==="GET" && path==="/staff/golden-samples/policies") {
    return json(await transaction(db=>listGoldenStoragePolicies(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/golden-samples/policies/draft") {
    return extraWrite(req,path,actor,saveGoldenPolicyDraftSchema,(db,a,b)=>saveGoldenStoragePolicyDraft(db,a,b),201);
  }
  const goldenPolicyPublish=path.match(/^\/staff\/golden-samples\/policies\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && goldenPolicyPublish) {
    return extraWrite(req,path,actor,publishGoldenPolicySchema,
      (db,a,b)=>publishGoldenStoragePolicy(db,a,idSchema.parse(goldenPolicyPublish[1]),b,hash(getCookie(req,"session"))));
  }
  if(method==="GET" && path==="/staff/golden-samples/benchmarks") {
    const filters=z.object({
      state:z.string().trim().max(40).optional(),
      org_id:idSchema.optional(),warehouse_id:idSchema.optional(),
      q:z.string().trim().max(120).optional(),offset:z.coerce.number().int().min(0).max(1000000).optional(),
      unassigned:z.enum(["0","1"]).optional().transform(v=>v==="1"),
    }).parse(Object.fromEntries(url.searchParams));
    return json(await transaction(db=>listStaffGoldenBenchmarks(db,actorRequired(actor),filters)));
  }
  if(method==="POST" && path==="/staff/golden-samples/custody/run-sweep") {
    return extraWrite(req,path,actor,z.object({as_of:z.string().optional()}).passthrough(),
      (db,a,b)=>runGoldenSweepAdminAction(db,a,b));
  }
  const staffGoldenDetail=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})$/i);
  if(method==="GET" && staffGoldenDetail) {
    const replacement=z.string().trim().max(80).optional().parse(url.searchParams.get("replacement")??undefined);
    return json(await transaction(db=>getStaffGoldenBenchmarkDetail(db,actorRequired(actor),idSchema.parse(staffGoldenDetail[1]),replacement)));
  }
  const goldenFreeze=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})\/freeze$/i);
  if(method==="POST" && goldenFreeze) {
    return extraWrite(req,path,actor,freezeGoldenBenchmarkSchema,
      (db,a,b)=>freezeGoldenBenchmark(db,a,idSchema.parse(goldenFreeze[1]),b));
  }
  const goldenUnfreeze=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})\/unfreeze$/i);
  if(method==="POST" && goldenUnfreeze) {
    return extraWrite(req,path,actor,unfreezeGoldenBenchmarkSchema,
      (db,a,b)=>unfreezeGoldenBenchmark(db,a,idSchema.parse(goldenUnfreeze[1]),b,hash(getCookie(req,"session"))));
  }
  const staffGoldenReplace=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})\/replace$/i);
  if(method==="POST" && staffGoldenReplace) {
    return extraWrite(req,path,actor,replaceGoldenBenchmarkSchema,
      (db,a,b)=>replaceGoldenBenchmark(db,a,idSchema.parse(staffGoldenReplace[1]),b),201);
  }
  const staffGoldenRetire=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})\/retire$/i);
  if(method==="POST" && staffGoldenRetire) {
    return extraWrite(req,path,actor,retireGoldenBenchmarkSchema,
      (db,a,b)=>retireGoldenBenchmark(db,a,idSchema.parse(staffGoldenRetire[1]),b));
  }
  const staffGoldenContract=path.match(/^\/staff\/golden-samples\/([a-f0-9-]{36})\/contracts$/i);
  if(method==="POST" && staffGoldenContract) {
    return extraWrite(req,path,actor,selectGoldenContractSchema,
      (db,a,b)=>createGoldenCustodyContract(db,a,idSchema.parse(staffGoldenContract[1]),b),201);
  }
  if(method==="GET" && path==="/staff/storage/putaway/context") {
    const wid=url.searchParams.get("warehouse_id")?idSchema.parse(url.searchParams.get("warehouse_id")):undefined;
    return json(await transaction(db=>getPutawayWorkbenchContext(db,actorRequired(actor),wid)));
  }
  if(method==="POST" && path==="/staff/storage/putaway") {
    return extraWrite(req,path,actor,executePutawayMoveSchema,
      (db,a,b)=>executePutawayMove(db,a,b));
  }
  const taskNote=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/operation-notes$/i);
  if(method==="POST"&&taskNote) return extraWrite(req,path,actor,operationNote,
    (db,a,b)=>appendTaskOperationNote(db,a,idSchema.parse(taskNote[1]),b.body),201);
  const orderNote=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/operation-notes$/i);
  if(method==="POST"&&orderNote) return extraWrite(req,path,actor,operationNote,
    (db,a,b)=>appendOrderOperationNote(db,a,idSchema.parse(orderNote[1]),b.body),201);
  const taskCompleteness=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/completeness$/i);
  if(method==="GET" && taskCompleteness) return json(await transaction(db=>checkTaskCompleteness(db,actorRequired(actor),idSchema.parse(taskCompleteness[1]))));
  const taskShots=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/shots$/i);
  if(method==="POST" && taskShots) return extraWrite(req,path,actor,z.object({
    revision:revSchema,
    component:z.string().trim().min(1).max(40),
    shot_code:z.string().trim().min(1).max(80),
    media_id:idSchema,
  }),(db,a,b)=>recordTaskShot(db,a,idSchema.parse(taskShots[1]),b));
  const taskSteps=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/steps$/i);
  if(method==="POST" && taskSteps) return extraWrite(req,path,actor,z.object({
    step_code:z.enum(["prep","measure","visual","compare","qa_review"]),
    action:z.enum(["start","stop","record"]).optional(),
    started_at:z.iso.datetime({offset:true}).optional(),
    ended_at:z.iso.datetime({offset:true}).optional(),
    seconds:z.number().int().min(1).max(86400).optional(),
  }),(db,a,b)=>recordTaskStep(db,a,idSchema.parse(taskSteps[1]),b));
  const report=path.match(/^\/orders\/([a-f0-9-]{36})\/report(?:\/versions\/(\d+)(\/file)?)?$/i);
  if(method==="GET" && report) {
    const a=actorRequired(actor);
    const orderId=idSchema.parse(report[1]);
    const version=report[2]?z.coerce.number().int().min(1).max(2147483647).parse(report[2]):undefined;
    if(report[3] && version!==undefined) {
      const file=await readSignedLegacyPdf(a,{orderId,version,
        expires:url.searchParams.get("expires")??"",signature:url.searchParams.get("sig")??""},()=>actorFrom(req));
      const response=binary(file);
      const reportCode=String(file.reportCode??"").replace(/[^A-Z0-9-]/gi,"")||"inspection-report";
      response.headers.set("content-disposition",`attachment; filename="${reportCode}-v${file.version}.pdf"`);
      return response;
    }
    const r=await transaction(db=>readReport(db,a,orderId,version));
    return json({id:r.id,version:r.version,state:r.state,snapshot:r.snapshot,published_at:r.published_at,amend_reason:r.amend_reason,versions:r.versions});
  }
  const reportDisputes=path.match(/^\/orders\/([a-f0-9-]{36})\/report\/disputes$/i);
  if(method==="POST" && reportDisputes) {
    return extraWrite(req,path,actor,z.object({
      version:z.number().int().positive().optional(),
      item_code:z.string().trim().min(1).max(80).optional(),
      item_key:z.string().trim().min(1).max(80),
      subject:z.string().trim().min(2).max(150).optional(),
      message:z.string().trim().min(2).max(2000),
    }),(db,a,b)=>createReportDispute(db,a,idSchema.parse(reportDisputes[1]),b),201);
  }
  const reportCandidate=path.match(/^\/staff\/reports\/([a-f0-9-]{36})\/candidate$/i);
  if(method==="PATCH" && reportCandidate) {
    return extraWrite(req,path,actor,z.object({
      revision:revSchema,
      translations:z.array(z.object({
        section:z.number().int().nonnegative(),
        result:z.number().int().nonnegative(),
        typed_value_en:z.string().trim().min(1).max(2000).optional(),
        reason_en:z.string().trim().min(1).max(2000).optional(),
        annotations_en:z.array(z.string().trim().max(200)).optional(),
      })).min(1),
    }),(db,a,b)=>translateReportCandidate(db,a,idSchema.parse(reportCandidate[1]),b));
  }
  const mediaUrlRoute=path.match(/^\/media\/([a-f0-9-]{36})\/url$/i);
  if(method==="GET" && mediaUrlRoute) {
    return json(await transaction(db=>createMediaReadUrl(db,actorRequired(actor),idSchema.parse(mediaUrlRoute[1]))));
  }
  const mediaPutRoute=path.match(/^\/media\/([a-f0-9-]{36})\/put$/i);
  if(method==="PUT" && mediaPutRoute) {
    csrf(req);
    guard(Number(req.headers.get("content-length")??0)<=25_100_000,"BODY_TOO_LARGE","Photo is too large.",413);
    const bytes=Buffer.from(await req.arrayBuffer());
    const id=idSchema.parse(mediaPutRoute[1]),expires=url.searchParams.get("expires")??"",sig=url.searchParams.get("sig")??"";
    if(await isReinspectionUpload(id)) {
      return json(await putReinspectionStaging(actorRequired(actor),hash(getCookie(req,"session")),id,expires,sig,bytes));
    }
    return json(await transaction(async db=>{
      await checkSignatureUpload(db,actor,hash(getCookie(req,"session")),id);
      return putMediaStaging(db,id,expires,sig,bytes);
    }));
  }
  const mediaCompleteRoute=path.match(/^\/media\/([a-f0-9-]{36})\/complete$/i);
  if(method==="POST" && mediaCompleteRoute) {
    const id=idSchema.parse(mediaCompleteRoute[1]);
    if(await isReinspectionUpload(id)) {
      csrf(req);
      const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
      z.object({}).parse(await input(req));
      return json(await completeReinspectionUpload(a,hash(getCookie(req,"session")),id,{scope:a.id+":"+path,key}));
    }
    return extraWrite(req,path,actor,z.object({}),async(db,a)=>{
      await checkSignatureUpload(db,a,hash(getCookie(req,"session")),id);
      return completeMediaUpload(db,a,id);
    });
  }
  if(method==="POST" && path==="/media/upload-url") {
    return extraWrite(req,path,actor,uploadUrlInputSchema,
      (db,a,b)=>createMediaUploadUrl(db,a,b),201);
  }
  const media=path.match(/^\/media\/([a-f0-9-]{36})$/i);
  if(method==="GET" && media) {
    const variant=z.enum(["original","thumb"]).default("original").parse(url.searchParams.get("variant")??"original");
    return transaction(async db=>binary(await readMediaBinary(
      db,
      actorRequired(actor),
      idSchema.parse(media[1]),
      variant,
      url.searchParams.get("expires"),
      url.searchParams.get("sig")
    )));
  }
  const scanRoute=path.match(/^\/staff\/scan\/([^/]+)$/);
  if(method==="GET" && scanRoute) {
    const code=decodeURIComponent(scanRoute[1]);
    const carrierCode=url.searchParams.get("carrier_code")?.trim()||null;
    return json(await transaction(db=>scanWarehouseCode(db,actorRequired(actor),code,carrierCode)));
  }
  if(method==="POST" && (path==="/staff/labels/print" || path==="/staff/labels")) {
    return extraWrite(req,path,actor,labelPrintInputSchema,
      (db,a,b)=>printLabels(db,a,b));
  }
  if(method==="POST" && (path==="/staff/labels/verify" || path==="/staff/labels/verify-readback")) {
    return extraWrite(req,path,actor,labelVerifyInputSchema,
      (db,a,b)=>verifyLabelReadback(db,a,b));
  }
  const labelPdfRoute=path.match(/^\/staff\/labels\/([a-f0-9-]{36})\/file$/i);
  if(method==="GET" && labelPdfRoute) {
    return transaction(async db=>binary(await readLabelPdf(db,actorRequired(actor),idSchema.parse(labelPdfRoute[1]))));
  }
  const labelPreviewRoute=path.match(/^\/staff\/labels\/([a-f0-9-]{36})\/preview\.png$/i);
  if(method==="GET" && labelPreviewRoute) {
    return transaction(async db=>binary(await readLabelPreviewPng(db,actorRequired(actor),idSchema.parse(labelPreviewRoute[1]))));
  }
  if(method==="POST" && path==="/staff/scan/decode-image") {
    csrf(req);
    const a=actorRequired(actor);
    role(a,"super_admin","warehouse_admin","receiver","inspector","reviewer");
    const ct=req.headers.get("content-type")??"";
    let bytes:Buffer;
    if(ct.includes("multipart/form-data")) {
      const form=await req.formData(),file=form.get("photo")??form.get("image");
      guard(file instanceof File && file.size>0,"FILE_INVALID","Choose an image to decode.",422);
      bytes=Buffer.from(await file.arrayBuffer());
    } else {
      const body=z.object({image_base64:z.string().min(16)}).parse(await input(req));
      const clean=body.image_base64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i,"");
      bytes=Buffer.from(clean,"base64");
    }
    const decoded=await decodeLabelImage(bytes);
    const resolved=decoded.decoded && decoded.code
      ?await transaction(db=>scanWarehouseCode(db,a,decoded.code!,url.searchParams.get("carrier_code")?.trim()||null))
      :null;
    return json({...decoded,decoded_code:decoded.code,scan_result:resolved});
  }
  if(method==="GET" && path==="/staff/intake/context") {
    const trackingNo=url.searchParams.get("tracking_no")?.trim()||undefined;
    const packageId=url.searchParams.get("package_id")?idSchema.parse(url.searchParams.get("package_id")):undefined;
    return json(await transaction(db=>getIntakeContext(db,actorRequired(actor),{tracking_no:trackingNo,package_id:packageId})));
  }
  const pkgDiscrepancy=path.match(/^\/staff\/packages\/([a-f0-9-]{36})\/discrepancy$/i);
  if(method==="POST" && pkgDiscrepancy) {
    return extraWrite(req,path,actor,z.object({
      revision:revSchema,
      order_id:idSchema.optional(),
      discrepancy_type:z.enum(["shortage","overage","wrong_item","partial_shipment_in_transit"]),
      expected_qty:z.number().int().nonnegative(),
      actual_qty:z.number().int().nonnegative(),
      note:z.string().trim().min(4).max(1000),
      evidence_ids:z.array(idSchema).optional(),
    }),(db,a,b)=>reportPackageQuantityDiscrepancy(db,a,idSchema.parse(pkgDiscrepancy[1]),b));
  }
  const pkgOpenPhotos=path.match(/^\/staff\/packages\/([a-f0-9-]{36})\/open-photos$/i);
  if(method==="POST" && pkgOpenPhotos) {
    return extraWrite(req,path,actor,z.object({
      revision:revSchema,
      open_media_ids:z.array(idSchema).min(1).max(12),
    }),(db,a,b)=>attachPackageOpenPhotos(db,a,idSchema.parse(pkgOpenPhotos[1]),b));
  }
  if(method==="POST" && path==="/staff/media") {
    csrf(req);
    const a=actorRequired(actor);role(a,"receiver","warehouse_admin","inspector","support","finance","super_admin");
    guard(Number(req.headers.get("content-length")??0)<=15_500_000,"BODY_TOO_LARGE","File is too large.",413);
    const form=await req.formData(),file=form.get("file")??form.get("photo");
    guard(file instanceof File,"FILE_INVALID","Choose a file.",422);
    const kind=photoKinds.parse(form.get("kind")),bytes=Buffer.from(await file.arrayBuffer());
    return json(await transaction(db=>savePhoto(db,a,bytes,kind)),201);
  }
  if(method==="POST" && path==="/me/media") {
    csrf(req);
    const a=actorRequired(actor);organization(a);
    guard(Number(req.headers.get("content-length")??0)<=15_500_000,"BODY_TOO_LARGE","File exceeds 15 MB limit.",413);
    const form=await req.formData(),file=form.get("file")??form.get("photo");
    guard(file instanceof File,"FILE_INVALID","Choose an image or PDF file.",422);
    const bytes=Buffer.from(await file.arrayBuffer());
    return json(await transaction(db=>savePhoto(db,a,bytes,"attachment")),201);
  }
  const claim=path.match(/^\/staff\/intake-claims\/([a-f0-9-]{36})\/decision$/i);
  if(method==="POST" && claim) return extraWrite(req,path,actor,z.object({
    decision:z.enum(["approve","reject"]),reason:z.string().trim().min(4).max(1000)
  }),(db,a,b)=>decideIntakeClaim(db,a,idSchema.parse(claim[1]),b.decision,b.reason));
  const pkgQuarantine=path.match(/^\/staff\/packages\/([a-f0-9-]{36})\/quarantine$/i);
  if(method==="POST" && pkgQuarantine) return extraWrite(req,path,actor,z.object({
    revision:revSchema,reason:z.string().trim().min(4).max(1000),location_id:idSchema.optional(),evidence_ids:z.array(idSchema).optional()
  }),(db,a,b)=>quarantinePackage(db,a,idSchema.parse(pkgQuarantine[1]),b));
  const lateComparison=path.match(/^\/staff\/packages\/([a-f0-9-]{36})\/late-sample-review$/i);
  if(method==="POST"&&lateComparison) return parcelReceiptWrite(req,path,actor,lateComparison[1],
    z.object({revision:revSchema,reason:z.string().trim().min(4).max(1000)}).strict(),reviewLateComparisonParcel);
  const pkgBindOwner=path.match(/^\/staff\/packages\/([a-f0-9-]{36})\/bind-owner$/i);
  if(method==="POST" && pkgBindOwner) return extraWrite(req,path,actor,z.object({
    revision:revSchema,receiving_code:z.string().trim().min(3).max(64),evidence_ids:z.array(idSchema).min(1),reason:z.string().trim().min(4).max(1000)
  }),(db,a,b)=>bindUnmatchedPackageOwner(db,a,idSchema.parse(pkgBindOwner[1]),b));
  const itemQuarantine=path.match(/^\/staff\/items\/([a-f0-9-]{36})\/quarantine$/i);
  if(method==="POST" && itemQuarantine) return extraWrite(req,path,actor,z.object({
    revision:revSchema,reason:z.string().trim().min(4).max(1000),location_id:idSchema.optional()
  }),(db,a,b)=>quarantineItem(db,a,idSchema.parse(itemQuarantine[1]),b));
  const itemUnassign=path.match(/^\/staff\/items\/([a-f0-9-]{36})\/unassign$/i);
  if(method==="POST" && itemUnassign) return extraWrite(req,path,actor,z.object({
    revision:revSchema,reason:z.string().trim().min(4).max(1000)
  }),(db,a,b)=>unassignItem(db,a,idSchema.parse(itemUnassign[1]),b));
  const itemIdentify=path.match(/^\/staff\/(items|samples)\/([a-f0-9-]{36})\/identify$/i);
  if(method==="POST" && itemIdentify) return extraWrite(req,path,actor,z.object({
    revision:revSchema,
    matches_advice:z.boolean(),
    actual_label_info:z.record(z.string(),z.unknown()).optional(),
    mismatch_note:z.string().trim().max(1000).optional(),
    media_ids:z.array(idSchema).optional(),
    evidence_ids:z.array(idSchema).optional(),
    order_line_id:idSchema.optional(),
    expected_item_id:idSchema.optional(),
  }),(db,a,b)=>identifyItem(db,a,idSchema.parse(itemIdentify[2]),b));
  const mismatchResp=path.match(/^\/orders\/([a-f0-9-]{36})\/mismatch-response$/i);
  if(method==="POST" && mismatchResp) return extraWrite(req,path,actor,z.object({
    revision:revSchema.optional(),
    expected_item_id:idSchema.optional(),
    sample_label:z.string().trim().max(120).optional(),
    item_id:idSchema.optional(),
    decision:z.enum(["proceed_as_received","replace_sample","return_sample"]),
    note:z.string().trim().max(1000).optional(),
  }),(db,a,b)=>respondOrderMismatch(db,a,idSchema.parse(mismatchResp[1]),b));
  const convertTwo=path.match(/^\/orders\/([a-f0-9-]{36})\/convert-to-two$/i);
  if(method==="POST" && convertTwo) return extraWrite(req,path,actor,z.object({
    revision:revSchema.optional(),
    expected_item_id:idSchema.optional(),
    drop_label:z.string().trim().max(120).optional(),
    reason:z.string().trim().max(1000).optional(),
  }),(db,a,b)=>convertOrderToTwo(db,a,idSchema.parse(convertTwo[1]),b));
  const orderExtend=path.match(/^\/orders\/([a-f0-9-]{36})\/extend$/i);
  if(method==="POST" && orderExtend) return extraWrite(req,path,actor,z.object({
    revision:revSchema,
    extend_days:z.number().int().min(1).max(30),
    reason:z.string().trim().min(2).max(1000),
  }),(db,a,b)=>extendOrderArrival(db,a,idSchema.parse(orderExtend[1]),b));
  const scopeAdditions=path.match(/^\/orders\/([a-f0-9-]{36})\/scope-additions$/i);
  if(method==="POST" && scopeAdditions) return extraWrite(req,path,actor,z.object({
    revision:revSchema,
    reason:z.string().trim().min(1).max(1000),
    positions:z.array(idSchema),
    additions:z.array(z.object({
      order_line_id:idSchema,
      count:z.number().int().min(1).max(100),
      declared_fields:z.array(z.record(z.string(),z.unknown())).optional(),
    })).min(1),
  }),(db,a,b)=>scopeProposal(db,a,idSchema.parse(scopeAdditions[1]),b),201);
  const verification=path.match(/^\/me\/parcels\/([a-f0-9-]{36})\/tracking-verification$/i);
  if(verification && method==="GET") return json(await transaction(db=>verificationState(db,actorRequired(actor),idSchema.parse(verification[1]))));
  if(verification && method==="POST") return extraWrite(req,path,actor,z.object({revision:revSchema,
    carrier_code:z.string().min(1).max(40),phone:z.string().max(30).optional()
  }),(db,a,b)=>verifyTracking(db,a,idSchema.parse(verification[1]),b));
  const parcelRefresh=path.match(/^\/me\/parcels\/([a-f0-9-]{36})\/tracking\/refresh$/i);
  if(parcelRefresh && method==="POST") return extraWrite(req,path,actor,z.object({}),
    (db,a)=>refreshTracking(db,a,idSchema.parse(parcelRefresh[1]),"advice"),202);
  const shipmentRefresh=path.match(/^\/shipments\/([a-f0-9-]{36})\/tracking\/refresh$/i);
  if(shipmentRefresh && method==="POST") return extraWrite(req,path,actor,z.object({}),
    (db,a)=>refreshTracking(db,a,idSchema.parse(shipmentRefresh[1]),"shipment"),202);
  const parcelCorrect=path.match(/^\/me\/parcels\/([a-f0-9-]{36})\/correct$/i);
  if(parcelCorrect && method==="POST") return extraWrite(req,path,actor,z.object({
    revision:revSchema,carrier_code:z.string().min(1).max(40),tracking_no:z.string().min(5).max(80),
    reason:z.string().trim().min(4).max(1000),phone:z.string().max(30).optional()
  }),(db,a,b)=>correctCustomerParcelTracking(db,a,idSchema.parse(parcelCorrect[1]),b));
  const staffCorrect=path.match(/^\/staff\/tracking\/([a-f0-9-]{36})\/correct$/i);
  if(staffCorrect && method==="POST") return extraWrite(req,path,actor,z.object({
    revision:revSchema,carrier_code:z.string().min(1).max(40),tracking_no:z.string().min(5).max(80),
    reason:z.string().trim().min(4).max(1000),evidence_ids:z.array(idSchema).optional(),phone:z.string().max(30).optional()
  }),(db,a,b)=>correctStaffTracking(db,a,idSchema.parse(staffCorrect[1]),b,hash(getCookie(req,"session"))));
  const correctionReview=path.match(/^\/staff\/tracking\/([a-f0-9-]{36})\/corrections\/([a-f0-9-]{36})\/review$/i);
  if(correctionReview && method==="POST") return extraWrite(req,path,actor,z.object({
    revision:revSchema,decision:z.enum(["approve","reject"]),note:z.string().trim().min(4).max(1000),confirmed:z.boolean().optional()
  }),(db,a,b)=>reviewWaybillCorrection(db,a,idSchema.parse(correctionReview[1]),idSchema.parse(correctionReview[2]),b,hash(getCookie(req,"session"))));
  const staffTranslation=path.match(/^\/staff\/tracking\/([a-f0-9-]{36})\/translations$/i);
  if(staffTranslation && method==="POST") return extraWrite(req,path,actor,z.object({
    tracking_event_id:idSchema,source_hash:z.string().min(8).max(128),text_en:z.string().trim().min(2).max(2000)
  }),(db,a,b)=>submitTrackingTranslation(db,a,idSchema.parse(staffTranslation[1]),b),201);
  const approveTranslation=path.match(/^\/staff\/tracking-translations\/([a-f0-9-]{36})\/approve$/i);
  if(approveTranslation && method==="POST") return extraWrite(req,path,actor,z.object({}),
    (db,a)=>approveTrackingTranslation(db,a,idSchema.parse(approveTranslation[1])));
  const alertRoute=path.match(/^\/staff\/tracking-alerts\/([a-f0-9-]{36})$/i);
  if(alertRoute && method==="POST") return extraWrite(req,path,actor,z.object({
    action:z.enum(["acknowledge","resolve"]),note:z.string().trim().max(500).optional()
  }),(db,a,b)=>updateTrackingAlert(db,a,idSchema.parse(alertRoute[1]),b));
  if(method==="POST" && path==="/staff/disposals") return extraWrite(req,path,actor,z.object({
    org_id:idSchema.optional(),
    item_ids:z.array(idSchema).min(1).max(100),
    reason:z.string().trim().min(2).max(1000),
    legal_basis:z.string().trim().max(300).optional(),
    legal_basis_version:z.string().trim().max(300).optional(),
    customer_authorized:z.boolean().optional(),
    notice_evidence_ids:z.array(idSchema).optional(),
  }),createDisposalCase,201);
  const disposalApprove=path.match(/^\/staff\/disposals\/([a-f0-9-]{36})\/approve$/i);
  if(disposalApprove && method==="POST") return extraWrite(req,path,actor,z.object({
    revision:revSchema,
    list_hash:z.string().min(8).max(128).optional(),
    legal_basis:z.string().trim().min(2).max(300).optional(),
    customer_authorized:z.boolean().optional(),
    evidence_note:z.string().trim().min(2).max(1000).optional(),
    reason:z.string().trim().min(2).max(1000).optional(),
    evidence_ids:z.array(idSchema).optional(),
  }),(db,a,b)=>approveDisposalCase(db,a,idSchema.parse(disposalApprove[1]),b));
  const disposalExecute=path.match(/^\/staff\/disposals\/([a-f0-9-]{36})\/execute$/i);
  if(disposalExecute && method==="POST") return extraWrite(req,path,actor,z.object({
    revision:revSchema,
    media_ids:z.array(idSchema).max(20).optional(),
    execution_note:z.string().trim().min(2).max(1000).optional(),
    method:z.string().trim().max(100).optional(),
    witness_note:z.string().trim().max(1000).optional(),
  }),(db,a,b)=>executeDisposalCase(db,a,idSchema.parse(disposalExecute[1]),b));
  if(method==="POST" && path==="/staff/admin/disposal-execution-switch")
    return extraWrite(req,path,actor,staffSchemas.disposalSwitch,(db,a,b)=>setDisposalExecutionSwitch(db,a,b,hash(getCookie(req,"session"))));
  if(method==="GET" && path==="/staff/admin/launch-readiness")
    return json(await transaction(db=>evaluateLaunchReadiness(db,actorRequired(actor))));
  if(method==="POST" && path==="/staff/admin/rehearsal-runs")
    return extraWrite(req,path,actor,staffSchemas.rehearsalRun,recordRehearsalRun,201);
  if(method==="POST" && path==="/staff/admin/legal-entity")
    return extraWrite(req,path,actor,staffSchemas.legalEntity,configureLegalEntity);
  if(method==="POST" && path==="/staff/admin/launch-signoff") {
    csrf(req);
    const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key"));
    const data=staffSchemas.launchSignoff.parse(await input(req)), scope=a.id+":"+path;
    return privateJson(await transaction(async db=>{
      requireStagingSignoff(a,data.target_mode);
      await lock(db,scope+":"+key);
      await requireCurrentLaunchOperator(db,a,hash(getCookie(req,"session")),"staging_only");
      const result=await idempotent(db,scope,key,data,()=>recordLaunchSignoff(db,a,data));
      requireStagingSignoff(a,result?.effective_mode,result?.signoff?.target_mode,result?.signoff?.effective_mode);
      return result;
    }));
  }
  const manual=path.match(/^\/orders\/([a-f0-9-]{36})\/manual-quote-request$/i);
  if(method==="POST" && manual) return extraWrite(req,path,actor,z.object({revision:revSchema,reason:z.string().trim().min(4).max(1200)}),
    (db,a)=>{ organization(a); idSchema.parse(manual[1]); return retiredOrderEntry(db,a,"requestManualQuote"); });
  const orderInstruction=path.match(/^\/orders\/([a-f0-9-]{36})\/inspection-instructions$/i);
  if(method==="GET"&&orderInstruction) {
    return json(await transaction(db=>listOrderInstructionsForCustomer(db,actorRequired(actor),idSchema.parse(orderInstruction[1]))));
  }
  if(method==="POST"&&orderInstruction) return extraWrite(req,path,actor,createOrderInstructionSchema,
    (db,a,b)=>submitOrderInstruction(db,a,idSchema.parse(orderInstruction[1]),b),201);
  if(method==="GET" && path==="/me/cases") {
    const query=customerCaseQuery.parse(Object.fromEntries(url.searchParams));
    return json(await transaction(db=>customerCaseHistory(db,actorRequired(actor),query)));
  }
  if(method==="POST" && path==="/me/cases") {
    const schema=z.object({subject:z.string().trim().min(2,"Enter a subject of at least 2 characters.").max(150,"Use 150 characters or fewer for the subject."),
      message:z.string().trim().min(2,"Enter a message of at least 2 characters.").max(2000,"Use 2,000 characters or fewer for the message."),
      order_id:idSchema.optional(),category:orderCaseCategory.optional(),parcel_id:idSchema.optional(),
      discrepancy_resolution:discrepancyResolutionKind.optional(),
      discrepancy_kind:z.enum(["shortage","overage","damaged_outer"]).optional()});
    if(req.headers.get("content-type")?.startsWith("multipart/form-data")) {
      csrf(req);
      const customer=actorRequired(actor);organization(customer);
      const key=idSchema.parse(req.headers.get("idempotency-key"));
      const {form,photos}=await supportPhotosForm(req);
      const v=schema.parse({subject:form.get("subject"),message:form.get("message"),
        order_id:form.get("order_id")||undefined,category:form.get("category")||undefined,parcel_id:form.get("parcel_id")||undefined,
        discrepancy_resolution:form.get("discrepancy_resolution")||undefined,discrepancy_kind:form.get("discrepancy_kind")||undefined});
      return json(await transaction(db=>idempotent(db,customer.id+":"+path,key,{...v,photo:hash(Buffer.concat(photos))},
        ()=>reportIssue(db,customer,v.subject,v.message,v.order_id,v.category,v.parcel_id,photos,v.discrepancy_resolution,v.discrepancy_kind))));
    }
    return extraWrite(req,path,actor,schema,(db,a,v)=>reportIssue(db,a,v.subject,v.message,v.order_id,v.category,v.parcel_id,undefined,v.discrepancy_resolution,v.discrepancy_kind));
  }
  if(method==="POST" && path==="/staff/admin/warehouse-addresses")
    return extraWrite(req,path,actor,staffSchemas.address,setAddress);
  const warehouseAddrUpdate=path.match(/^\/staff\/admin\/warehouse-addresses\/([a-f0-9-]{36})$/i);
  if(method==="POST" && warehouseAddrUpdate)
    return extraWrite(req,path,actor,staffSchemas.addressUpdate,(db,a,b)=>updateWarehouseAddress(db,a,idSchema.parse(warehouseAddrUpdate[1]),b));
  if(method==="POST" && path==="/staff/admin/calendar")
    return extraWrite(req,path,actor,staffSchemas.businessCalendar,updateBusinessCalendar);
  if(method==="POST" && path==="/staff/admin/terms")
    return extraWrite(req,path,actor,staffSchemas.termsCreate,createTermsVersion,201);
  const termsPublish=path.match(/^\/staff\/admin\/terms\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && termsPublish)
    return extraWrite(req,path,actor,z.object({}),(db,a)=>publishTermsVersion(db,a,idSchema.parse(termsPublish[1])));
  const staffRolesRoute=path.match(/^\/staff\/users\/([a-f0-9-]{36})\/roles$/i);
  if(method==="POST" && staffRolesRoute)
    return extraWrite(req,path,actor,staffSchemas.staffRolesUpdate,(db,a,b)=>staffUpdateUserRoles(db,a,idSchema.parse(staffRolesRoute[1]),b,hash(getCookie(req,"session"))));
  if(method==="POST" && path==="/staff/admin/templates")
    return extraWrite(req,path,actor,staffSchemas.template,newTemplate);
  const publish=path.match(/^\/staff\/admin\/templates\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && publish) return extraWrite(req,path,actor,z.object({}),(db,a)=>publishTemplate(db,a,idSchema.parse(publish[1])));
  if(method==="POST" && path==="/staff/admin/capabilities")
    return extraWrite(req,path,actor,staffSchemas.capability,createCapability);
  const capApprove=path.match(/^\/staff\/admin\/capabilities\/([a-f0-9-]{36})\/approve$/i);
  if(method==="POST" && capApprove) return extraWrite(req,path,actor,z.object({}),(db,a)=>approveCapability(db,a,idSchema.parse(capApprove[1])));
  const capRevoke=path.match(/^\/staff\/admin\/capabilities\/([a-f0-9-]{36})\/revoke$/i);
  if(method==="POST" && capRevoke) return extraWrite(req,path,actor,staffSchemas.capabilityRevoke,(db,a,b)=>revokeCapability(db,a,idSchema.parse(capRevoke[1]),b.reason));
  if(method==="POST" && path==="/staff/admin/categories")
    return extraWrite(req,path,actor,staffSchemas.categoryCreate,createCategory);
  const catStatus=path.match(/^\/staff\/admin\/categories\/([a-z0-9_-]{2,64})\/status$/i);
  if((method==="POST"||method==="PUT") && catStatus) {
    return extraWrite(req,path,actor,staffSchemas.categoryStatus,async(db,a,b)=>{
      const rawRef=catStatus[1];
      const catId=idSchema.safeParse(rawRef).success
        ? rawRef
        : (await one<{id:string}>(db,"select id from categories where slug=$1",[rawRef.toLowerCase()])).id;
      return updateCategoryStatus(db,a,catId,b);
    });
  }
  if(method==="POST" && path==="/staff/admin/offers")
    return extraWrite(req,path,actor,staffSchemas.offer,upsertOffer);
  const skuPrice=path.match(/^\/staff\/admin\/skus\/([a-z0-9_-]{2,80})\/prices$/i);
  if(method==="POST" && skuPrice) return extraWrite(req,path,actor,staffSchemas.skuPrice,retireSkuPriceWrite);
  const skuStatus=path.match(/^\/staff\/admin\/skus\/([a-z0-9_-]{2,80})\/status$/i);
  if(method==="POST" && skuStatus) return extraWrite(req,path,actor,z.object({enabled:z.boolean()}),(db,a,b)=>setOfferEnabled(db,a,skuStatus[1].toLowerCase(),b));
  const refRelease=path.match(/^\/me\/reference-samples\/([a-f0-9-]{36})\/release$/i);
  if(method==="POST" && refRelease) return extraWrite(req,path,actor,staffSchemas.referenceRelease,(db,a,b)=>releaseReferenceSample(db,a,idSchema.parse(refRelease[1]),b));
  const cancelDisp=path.match(/^\/me\/dispositions\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && cancelDisp) return extraWrite(req,path,actor,z.object({revision:revSchema.optional(),reason:z.string().trim().max(1000).optional()}),
    (db,a,b)=>cancelDisposition(db,a,idSchema.parse(cancelDisp[1]),b));
  const linkParcel=path.match(/^\/me\/parcels\/([a-f0-9-]{36})\/link-order$/i);
  if(method==="POST" && linkParcel) return extraWrite(req,path,actor,z.object({order_id:idSchema}),
    (db,a,b)=>linkParcelToOrder(db,a,idSchema.parse(linkParcel[1]),b));
  if(method==="GET" && path==="/staff/object-summary") {
    const q=z.object({
      kind:z.enum(["tracking","package","item","batch"]),
      ref:z.string().trim().min(1).max(120),
    }).parse({kind:url.searchParams.get("kind"),ref:url.searchParams.get("ref")});
    return json(await transaction(db=>readStaffObjectSummary(db,actorRequired(actor),q.kind,q.ref)));
  }
  const custBatch=path.match(/^\/dispatch-batches\/([a-f0-9-]{36})$/i);
  if(method==="GET" && custBatch) return json(await transaction(db=>readDispatchBatch(db,actorRequired(actor),idSchema.parse(custBatch[1]))));
  const amendBatch=path.match(/^\/dispatch-batches\/([a-f0-9-]{36})\/amend$/i);
  if(method==="POST" && amendBatch) return extraWrite(req,path,actor,z.object({
    revision:revSchema,
    destination:z.object({recipient:z.string().trim().min(1).max(120),phone:z.string().trim().min(1).max(40),address:z.string().trim().min(1).max(500),member_code:z.string().trim().max(80).optional()}).optional(),
    address_book_id:idSchema.optional(),
    address_snapshot_id:idSchema.optional(),
    remove_item_ids:z.array(idSchema).optional(),
    reason:z.string().trim().min(2).max(1000).optional().default("Customer amended dispatch batch"),
  }),(db,a,b)=>amendDispatchBatch(db,a,idSchema.parse(amendBatch[1]),b));
  if(method==="POST" && path==="/staff/admin/shipping-rates") {
    return extraWrite(req,path,actor,z.object({
      first_weight_g:z.number().int().positive(),
      first_cents:z.number().int().positive(),
      extra_step_g:z.number().int().positive(),
      extra_cents:z.number().int().nonnegative(),
      handling_cents:z.number().int().nonnegative(),
      zones:z.record(z.string(),z.object({
        first_weight_g:z.number().int().positive(),
        first_cents:z.number().int().positive(),
        extra_step_g:z.number().int().positive(),
        extra_cents:z.number().int().nonnegative(),
      })).optional(),
    }),publishShippingRate,201);
  }
  if(method==="POST" && path==="/staff/admin/shipping-rates/calculate") {
    return extraWrite(req,path,actor,z.object({
      rate_version_id:idSchema.optional(),
      zone:z.string().trim().max(80).optional(),
      parcels:z.array(z.object({weight_g:z.number().int().positive()})).min(1).max(50),
    }),calculateShippingPreview);
  }
  const manualBatchQuote=path.match(/^\/staff\/dispatch-batches\/([a-f0-9-]{36})\/manual-quote$/i);
  if(method==="POST" && manualBatchQuote) {
    return extraWrite(req,path,actor,z.object({
      revision:revSchema,
      rate_version_id:idSchema,
      manual_reason:z.string().trim().min(4).max(1000).optional(),
      parcels:z.array(z.object({
        item_ids:z.array(idSchema).min(1),
        weight_g:z.number().int().positive(),
        manual_amount_cents:z.number().int().nonnegative().optional(),
        manual_reason:z.string().trim().min(4).max(1000).optional(),
      })).min(1).max(50),
    }),(db,a,b)=>quoteBatch(db,a,idSchema.parse(manualBatchQuote[1]),b.revision,b.rate_version_id,b.parcels,b.manual_reason));
  }
  if(method==="POST" && path==="/staff/admin/storage/check-reminders") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>{role(a,"warehouse_admin","super_admin","support");return checkStorageReminders(db);});
  }
  if(method==="GET" && path==="/staff/admin/reconciliation") {
    const includeTest=url.searchParams.get("include_test")!=="0" && url.searchParams.get("test")!=="production";
    const query=z.string().trim().max(80).parse(url.searchParams.get("q")??"");
    const purpose=z.enum(["all","inspection","dispatch","storage"]).parse(url.searchParams.get("purpose")??"all");
    const page=z.coerce.number().int().min(1).max(10000).optional().parse(url.searchParams.get("page")??undefined);
    return json(await transaction(db=>reconcileFinance(db,actorRequired(actor),includeTest,{query,purpose,page})));
  }
  if(method==="GET" && path==="/staff/admin/finance/ledger") {
    const includeTest=url.searchParams.get("include_test")==="1" || url.searchParams.get("test")==="all";
    const limit=url.searchParams.get("limit")?z.coerce.number().int().min(1).max(200).parse(url.searchParams.get("limit")):30;
    return json(await transaction(db=>orderLedger(db,actorRequired(actor),{includeTest,limit})));
  }
  if(method==="GET" && path==="/staff/admin/finance/ledger.csv") {
    const includeTest=url.searchParams.get("include_test")==="1" || url.searchParams.get("test")==="all";
    const limit=url.searchParams.get("limit")?z.coerce.number().int().min(1).max(200).parse(url.searchParams.get("limit")):30;
    const csv=await transaction(db=>orderLedgerCsv(db,actorRequired(actor),{includeTest,limit}));
    return new Response(csv,{status:200,headers:{"content-type":"text/csv; charset=utf-8","content-disposition":'attachment; filename="qcwarehouse-order-ledger.csv"','cache-control':"no-store"}});
  }
  const store=path.match(/^\/staff\/dispositions\/([a-f0-9-]{36})\/storage-quote$/i);
  if(method==="POST" && store) return extraWrite(req,path,actor,z.object({days:z.number().int().min(1).max(365).optional()}),(db,a,b)=>storageQuote(db,a,idSchema.parse(store[1]),b));
  if(method==="GET" && path==="/staff/stocktakes") {
    const ids=url.searchParams.getAll("id");
    const stocktakeId=ids.length ? z.array(idSchema).length(1).parse(ids)[0] : undefined;
    return json(await transaction(db=>listStocktakes(db,actorRequired(actor),stocktakeId)));
  }
  if(method==="POST" && path==="/staff/stocktakes") {
    return extraWrite(req,path,actor,z.object({
      zone:z.string().trim().max(40).optional(),
      location_ids:z.array(idSchema).optional(),
      note:z.string().trim().max(500).optional(),
    }),createStocktake,201);
  }
  const stScan=path.match(/^\/staff\/stocktakes\/([a-f0-9-]{36})\/scan$/i);
  if(method==="POST" && stScan) {
    return extraWrite(req,path,actor,z.object({
      item_id:idSchema.optional(),
      item_code:z.string().trim().min(2).max(100).optional(),
      actual_location:z.string().trim().min(1).max(64).nullable().optional(),
      status:z.enum(["matched","relocated","missing","found"]),
      note:z.string().trim().max(1000).optional(),
      evidence_ids:z.array(idSchema).optional(),
    }),(db,a,b)=>scanStocktakeItem(db,a,idSchema.parse(stScan[1]),b));
  }
  const stSubmit=path.match(/^\/staff\/stocktakes\/([a-f0-9-]{36})\/submit$/i);
  if(method==="POST" && stSubmit) {
    return extraWrite(req,path,actor,z.object({
      reason:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>submitStocktake(db,a,idSchema.parse(stSubmit[1]),b));
  }
  const stApprove=path.match(/^\/staff\/stocktakes\/([a-f0-9-]{36})\/approve$/i);
  if(method==="POST" && stApprove) {
    return extraWrite(req,path,actor,z.object({
      decision:z.enum(["approve","recount"]),
      reason:z.string().trim().min(2).max(1000),
    }),(db,a,b)=>approveStocktake(db,a,idSchema.parse(stApprove[1]),b));
  }
  if(method==="GET" && path==="/staff/incidents") {
    return json(await transaction(db=>listIncidents(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/incidents") {
    return extraWrite(req,path,actor,z.object({
      item_id:idSchema.optional(),
      item_code:z.string().trim().min(2).max(100).optional(),
      order_id:idSchema.optional(),
      order_line_id:idSchema.optional(),
      kind:z.enum(["damage","loss","wrong_inspection"]),
      summary_en:z.string().trim().min(4).max(1000),
      internal_note:z.string().trim().max(1000).optional(),
      evidence_ids:z.array(idSchema).optional(),
    }).refine(v=>Boolean(v.item_id || v.item_code),{message:"Provide item_id or item_code."}),createIncident,201);
  }
  const incPropose=path.match(/^\/staff\/incidents\/([a-f0-9-]{36})\/propose$/i);
  if(method==="POST" && incPropose) {
    return extraWrite(req,path,actor,z.object({
      service_refund_cents:z.number().int().nonnegative().optional(),
      compensation_cents:z.number().int().nonnegative().optional(),
      currency:z.string().trim().max(10).optional(),
      summary_en:z.string().trim().min(4).max(1000),
      internal_note:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>proposeIncidentResolution(db,a,idSchema.parse(incPropose[1]),b));
  }
  const incApprove=path.match(/^\/staff\/incidents\/([a-f0-9-]{36})\/approve$/i);
  if(method==="POST" && incApprove) {
    return extraWrite(req,path,actor,z.object({
      reason:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>approveIncidentResolution(db,a,idSchema.parse(incApprove[1]),b));
  }
  const incResolve=path.match(/^\/staff\/incidents\/([a-f0-9-]{36})\/resolve$/i);
  if(method==="POST" && incResolve) {
    return extraWrite(req,path,actor,z.object({
      payout_reference:z.string().trim().min(2).max(200),
      payout_method:z.string().trim().min(2).max(100),
      paid_amount_cents:z.number().int().nonnegative(),
      currency:z.string().trim().max(10).optional(),
      proof_media_ids:z.array(idSchema).optional(),
      note:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>resolveIncidentCompensation(db,a,idSchema.parse(incResolve[1]),b));
  }
  const meIncRead=path.match(/^\/me\/incidents\/([a-f0-9-]{36})$/i);
  if(method==="GET" && meIncRead) {
    return json(await transaction(db=>customerReadIncident(db,actorRequired(actor),idSchema.parse(meIncRead[1]))));
  }
  const meIncResp=path.match(/^\/me\/incidents\/([a-f0-9-]{36})\/response$/i);
  if(method==="POST" && meIncResp) {
    return extraWrite(req,path,actor,z.object({
      decision:z.enum(["accept","reject"]),
      note:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>customerRespondIncident(db,a,idSchema.parse(meIncResp[1]),b));
  }
  const refundPrev=path.match(/^\/orders\/([a-f0-9-]{36})\/refund-preview$/i);
  if(method==="GET" && refundPrev) {
    return json(await transaction(async db=>{
      const a=actorRequired(actor);
      const ordId=idSchema.parse(refundPrev[1]);
      if(a.kind==="customer") {
        await one(db,"select id from orders where id=$1 and org_id=$2",[ordId,organization(a)]);
      } else {
        role(a,"support","finance","super_admin");
      }
      const preview=await computeOrderRefundStage(db,ordId,{
        platform_fault:url.searchParams.get("platform_fault")==="1",
        restricted_item:url.searchParams.get("restricted_item")==="1",
      });
      return {...preview,stage:preview};
    }));
  }
  const afterSales=path.match(/^\/orders\/([a-f0-9-]{36})\/after-sales$/i);
  if(method==="POST" && afterSales) {
    return extraWrite(req,path,actor,z.object({
      kind:z.enum(["re_inspect","service_refund"]).optional(),
      resolution_type:z.enum(["re_inspect","service_refund"]).optional(),
      reason:z.string().trim().min(2).max(1000),
      platform_fault:z.boolean().optional(),
      restricted_item:z.boolean().optional(),
    }),(db,a,b)=>requestOrderAfterSales(db,a,idSchema.parse(afterSales[1]),b),201);
  }
  const staffCloseOrder=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/close$/i);
  if(method==="POST" && staffCloseOrder) {
    return extraWrite(req,path,actor,z.object({
      revision:revSchema.optional(),
      note:z.string().trim().max(600).optional(),
    }),(db,a,b)=>closeOrderWithSixDimensionGate(db,a,idSchema.parse(staffCloseOrder[1]),b));
  }
  const staffResolveDispute=path.match(/^\/staff\/disputes\/([^/]+)\/resolve$/i);
  if(method==="POST" && staffResolveDispute) {
    csrf(req);
    const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key"));
    const id=decodeURIComponent(staffResolveDispute[1]),sessionHash=hash(getCookie(req,"session")??"");
    const data=z.object({
      decision:z.enum(["release_freeze","maintain_hold"]),
      reason:z.string().trim().min(2).max(1000),
    }).parse(await input(req));
    return privateJson(await transaction(db=>disputeDecisionOnce(db,a,sessionHash,a.id+":"+path,key,data,id,false,
      ()=>resolvePaymentDispute(db,a,id,data,sessionHash))));
  }
  const cancel=path.match(/^\/orders\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && cancel) return extraWrite(req,path,actor,z.object({revision:revSchema}),(db,a,b)=>cancelOrder(db,a,idSchema.parse(cancel[1]),b.revision));
  const hold=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/(hold|resume)$/i);
  if(method==="POST" && hold) return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(1000)}),(db,a,b)=>
    hold[2].toLowerCase()==="hold"?holdOrder(db,a,idSchema.parse(hold[1]),b.reason):resumeOrder(db,a,idSchema.parse(hold[1]),b.reason));
  if(method==="POST" && path==="/staff/storage/move") return extraWrite(req,path,actor,z.object({
    item_id:idSchema,
    revision:revSchema,
    location_id:idSchema,
    scanned_item_code:z.string().trim().min(2).max(64).optional(),
    scanned_location_code:z.string().trim().min(2).max(64).optional(),
    seal_code:z.string().trim().min(2).max(64).optional(),
  }),(db,a,b)=>moveItem(db,a,b.item_id,b.revision,b.location_id,{
    scanned_item_code:b.scanned_item_code,
    scanned_location_code:b.scanned_location_code,
    seal_code:b.seal_code,
  }));
  const fake=path.match(/^\/checkout\/demo\/([a-f0-9-]{36})$/i);
  if(method==="POST" && fake && isDemo()) return extraWrite(req,path,actor,z.object({}),(db,a)=>demoPay(db,a,idSchema.parse(fake[1])));

  // Customer Multi-Channel Payments & Manual PayPal Invoice
  if(method==="GET" && path==="/me/payment-channels") {
    const a=actorRequired(actor);
    const chargeParam=url.searchParams.get("charge_id");
    const chargeId=chargeParam?idSchema.parse(chargeParam):null;
    return json(await transaction(async db=>{
      const channels=await listCustomerPaymentChannels(db);
      let active_attempt:Record<string,unknown>|null=null;
      if(chargeId && a.kind==="customer") {
        active_attempt=(await db.query(
          `select p.id, p.provider, p.state, p.manual_state, p.external_invoice_no, p.invoice_url, p.payer_email,
                  p.state in ('succeeded','partially_refunded') and c.applied_payment_id is distinct from p.id reconciliation_required,
                  c.voided_at is null and
                    coalesce(i.expires_at,d.expires_at,s.expires_at)>clock_timestamp() quote_payable,
                  p.provider_data->>'customer_reported_paid_at' customer_reported_at,
                  p.provider_data->>'customer_reported_tx_ref' customer_reported_tx_ref
           from payments p join charge_items c on c.id=p.charge_item_id
           left join inspection_quotes i on i.id=c.inspection_quote_id
           left join dispatch_quote_versions d on d.id=c.dispatch_quote_id
           left join storage_quotes s on s.id=c.storage_quote_id
           where p.charge_item_id=$1 and c.org_id=$2 and p.state not in ('canceled','refunded')
           order by p.created_at desc limit 1`,
          [chargeId, organization(a)],
        )).rows[0]??null;
      }
      return {channels, active_attempt};
    }));
  }
  const chargePaypal=path.match(/^\/charges\/([a-f0-9-]{36})\/paypal-invoice$/i);
  if(method==="POST" && chargePaypal) {
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    return extraWrite(req,path,actor,z.object({payer_email:z.string().email().optional()}),
      (db,a,b)=>requestPaypalManualInvoice(db,a,idSchema.parse(chargePaypal[1]),key,b.payer_email));
  }
  const meReportPaypal=path.match(/^\/me\/payments\/([a-f0-9-]{36})\/report-paypal-paid$/i);
  if(method==="POST" && meReportPaypal) {
    return extraWrite(req,path,actor,z.object({
      transaction_ref:z.string().trim().max(128).optional(),
      payer_email:z.string().email().optional(),
      evidence_media_id:idSchema.optional(),
      note:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>customerReportPaypalPaid(db,a,idSchema.parse(meReportPaypal[1]),b));
  }

  // Admin Integrations Hub & Encrypted Secrets Vault
  if(method==="GET" && path==="/staff/admin/integrations") {
    const domParam=url.searchParams.get("domain");
    const dom=domParam?z.enum(["payment","ocr","logistics","email","storage","webhook"]).parse(domParam) as ProviderDomain:undefined;
    return json(await transaction(db=>listIntegrationHub(db,actorRequired(actor),dom)));
  }
  const intSecret=path.match(/^\/staff\/admin\/integrations\/([a-z0-9_]+)\/secrets$/i);
  if(method==="POST" && intSecret) {
    return extraWrite(req,path,actor,z.object({
      environment:z.enum(["sandbox","live"]),
      secret_name:z.string().trim().min(2).max(64),
      secret_value:z.string().trim().min(4).max(16000),
    }),(db,a,b)=>saveProviderSecret(db,a,hash(getCookie(req,"session")),{
      provider_key:intSecret[1],
      environment:b.environment as EnvMode,
      secret_name:b.secret_name,
      secret_value:b.secret_value,
    }));
  }
  const intRevoke=path.match(/^\/staff\/admin\/integrations\/([a-z0-9_]+)\/secrets\/revoke$/i);
  if(method==="POST" && intRevoke) {
    return extraWrite(req,path,actor,z.object({
      environment:z.enum(["sandbox","live"]),
      secret_name:z.string().trim().min(2).max(64),
    }),(db,a,b)=>revokeProviderSecret(db,a,hash(getCookie(req,"session")),{
      provider_key:intRevoke[1],
      environment:b.environment as EnvMode,
      secret_name:b.secret_name,
    }));
  }
  const intValidate=path.match(/^\/staff\/admin\/integrations\/([a-z0-9_]+)\/validate$/i);
  if(method==="POST" && intValidate) {
    return extraWrite(req,path,actor,z.object({
      environment:z.enum(["sandbox","live"]).optional(),
    }),(db,a,b)=>validateProviderConfig(db,a,intValidate[1],b.environment as EnvMode|undefined));
  }
  const intTest=path.match(/^\/staff\/admin\/integrations\/([a-z0-9_]+)\/test$/i);
  if(method==="POST" && intTest) {
    return extraWrite(req,path,actor,z.object({
      environment:z.enum(["sandbox","live"]).optional(),
    }),(db,a,b)=>testProviderConnection(db,a,hash(getCookie(req,"session")),intTest[1],b.environment as EnvMode|undefined));
  }
  const intUpdate=path.match(/^\/staff\/admin\/integrations\/([a-z0-9_]+)$/i);
  if(method==="POST" && intUpdate) {
    return extraWrite(req,path,actor,z.object({
      environment:z.enum(["sandbox","live"]).optional(),
      lifecycle_state:z.enum(["configured","verified","enabled","degraded","disabled","requires_approval"]).optional(),
      enabled:z.boolean().optional(),
      priority:z.number().int().min(1).max(999).optional(),
      is_primary:z.boolean().optional(),
      is_fallback:z.boolean().optional(),
      requires_icp:z.boolean().optional(),
      config:z.record(z.string(),z.unknown()).optional(),
    }),(db,a,b)=>updateIntegrationProvider(db,a,hash(getCookie(req,"session")),intUpdate[1],{
      ...b,
      environment:b.environment as EnvMode|undefined,
      lifecycle_state:b.lifecycle_state as LifecycleState|undefined,
    }));
  }

  // Admin Finance PayPal Manual Queue, Manual Refunds & Stripe Active Reconcile
  if(method==="GET" && path==="/staff/finance/paypal-invoices") {
    return json({rows:await transaction(db=>listPaypalManualQueue(db,actorRequired(actor)))});
  }
  const ppIssue=path.match(/^\/staff\/finance\/paypal-invoices\/([a-f0-9-]{36})\/issue$/i);
  if(method==="POST" && ppIssue) {
    return extraWrite(req,path,actor,z.object({
      external_invoice_no:z.string().trim().min(2).max(128),
      invoice_url:z.string().trim().max(500).optional(),
      payer_email:z.string().email().optional(),
      notes:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>issuePaypalManualInvoice(db,a,hash(getCookie(req,"session")),idSchema.parse(ppIssue[1]),b));
  }
  const ppReceipt=path.match(/^\/staff\/finance\/paypal-invoices\/([a-f0-9-]{36})\/record-receipt$/i);
  if(method==="POST" && ppReceipt) {
    return extraWrite(req,path,actor,z.object({
      external_transaction_id:z.string().trim().min(4).max(128),
      received_amount_cents:z.number().int().positive(),
      received_at:z.iso.datetime({offset:true}).optional(),
      fee_amount_cents:z.number().int().min(0).optional(),
      payer_email:z.string().email().optional(),
      evidence_media_id:idSchema.optional(),
      notes:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>recordPaypalManualReceipt(db,a,hash(getCookie(req,"session")),idSchema.parse(ppReceipt[1]),b));
  }
  const ppVerify=path.match(/^\/staff\/finance\/paypal-invoices\/([a-f0-9-]{36})\/verify$/i);
  if(method==="POST" && ppVerify) {
    return extraWrite(req,path,actor,z.object({
      decision:z.enum(["approve","reject"]),
      note:z.string().trim().max(1000).optional(),
      accept_overpayment:z.boolean().optional(),
      expected_recorded_at:z.iso.datetime({offset:true}).optional(),
    }),(db,a,b)=>verifyPaypalManualPayment(db,a,hash(getCookie(req,"session")),idSchema.parse(ppVerify[1]),b));
  }
  const ppCancel=path.match(/^\/staff\/finance\/paypal-invoices\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && ppCancel) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(500)}),
      (db,a,b)=>cancelPaypalManualInvoice(db,a,hash(getCookie(req,"session")),idSchema.parse(ppCancel[1]),b.reason));
  }
  const manualRefundExec=path.match(/^\/staff\/finance\/refunds\/([a-f0-9-]{36})\/execute-manual$/i);
  if(method==="POST" && manualRefundExec) {
    return extraWrite(req,path,actor,z.object({
      manual_refund_ref:z.string().trim().min(4).max(128),
      evidence_media_id:idSchema.optional(),
      notes:z.string().trim().max(1000).optional(),
    }),(db,a,b)=>executeManualRefund(db,a,hash(getCookie(req,"session")),idSchema.parse(manualRefundExec[1]),b));
  }
  // Customer & Admin OCR Endpoints
  if(method==="GET" && path==="/me/ocr/status") {
    return json(await transaction(db=>getCustomerOcrAvailability(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/me/ocr/jobs") {
    const ordId=url.searchParams.get("order_id")?idSchema.parse(url.searchParams.get("order_id")):undefined;
    return json(await transaction(db=>listCustomerOcrJobs(db,actorRequired(actor),ordId)));
  }
  const meOcrJob=path.match(/^\/me\/ocr\/jobs\/([a-f0-9-]{36})$/i);
  if(method==="GET" && meOcrJob) {
    return json(await transaction(db=>getOcrJobDetail(db,actorRequired(actor),idSchema.parse(meOcrJob[1]))));
  }
  if(method==="POST" && path==="/me/ocr/jobs") {
    return extraWrite(req,path,actor,z.object({
      media_id:idSchema.optional(),
      storage_object_id:idSchema.optional(),
      order_id:idSchema.optional(),
      batch_key:z.string().trim().max(128).optional(),
      purpose:z.enum(["purchase_evidence","size_chart","general_text"]).optional(),
      force_rerun:z.boolean().optional(),
      execute_now:z.boolean().optional(),
    }).refine((v)=>Boolean(v.media_id)!==Boolean(v.storage_object_id),{
      message:"Provide exactly one of media_id or storage_object_id.",
    }),(db,a,b)=>enqueueOcrJob(db,a,b),201);
  }
  const meOcrRetry=path.match(/^\/me\/ocr\/jobs\/([a-f0-9-]{36})\/retry$/i);
  if(method==="POST" && meOcrRetry) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>retryOcrJob(db,a,idSchema.parse(meOcrRetry[1])));
  }
  const meOcrCand=path.match(/^\/me\/ocr\/candidates\/([a-f0-9-]{36})$/i);
  if(method==="POST" && meOcrCand) {
    return extraWrite(req,path,actor,z.object({
      status:z.enum(["pending","confirmed","rejected"]).optional(),
      platform:z.string().trim().max(80).nullable().optional(),
      supplier_name:z.string().trim().max(120).nullable().optional(),
      platform_order_no:z.string().trim().max(120).nullable().optional(),
      tracking_no:z.string().trim().max(64).nullable().optional(),
      item_name:z.string().trim().min(1).max(200).optional(),
      sku_code:z.string().trim().max(80).nullable().optional(),
      color:z.string().trim().max(60).nullable().optional(),
      size:z.string().trim().max(40).nullable().optional(),
      quantity:z.number().int().min(1).max(9999).optional(),
      unit_price_text:z.string().trim().max(60).nullable().optional(),
      currency:z.string().trim().max(10).nullable().optional(),
      order_date:z.string().trim().max(40).nullable().optional(),
    }),(db,a,b)=>updateOcrCandidate(db,a,idSchema.parse(meOcrCand[1]),b));
  }
  const meOcrMerge=path.match(/^\/me\/ocr\/jobs\/([a-f0-9-]{36})\/merge$/i);
  if(method==="POST" && meOcrMerge) {
    return extraWrite(req,path,actor,z.object({candidate_ids:z.array(idSchema).min(2).max(20)}),
      (db,a,b)=>mergeOcrCandidates(db,a,idSchema.parse(meOcrMerge[1]),b.candidate_ids));
  }
  const meOcrSplit=path.match(/^\/me\/ocr\/candidates\/([a-f0-9-]{36})\/split$/i);
  if(method==="POST" && meOcrSplit) {
    return extraWrite(req,path,actor,z.object({quantities:z.array(z.number().int().min(1).max(9999)).min(2).max(20)}),
      (db,a,b)=>splitOcrCandidate(db,a,idSchema.parse(meOcrSplit[1]),b.quantities));
  }
  if(method==="GET" && path==="/staff/admin/ocr/jobs") {
    return json({jobs:await transaction(db=>adminListOcrJobs(db,actorRequired(actor)))});
  }
  if(method==="GET" && path==="/staff/admin/ocr/diagnostics") {
    return json(await transaction(db=>adminOcrDiagnostics(db,actorRequired(actor))));
  }
  const adminOcrRetry=path.match(/^\/staff\/admin\/ocr\/jobs\/([a-f0-9-]{36})\/retry$/i);
  if(method==="POST" && adminOcrRetry) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>adminRetryOcrJob(db,a,hash(getCookie(req,"session")),idSchema.parse(adminOcrRetry[1])));
  }
  const adminOcrCancel=path.match(/^\/staff\/admin\/ocr\/jobs\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && adminOcrCancel) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(300)}),
      (db,a,b)=>adminCancelOcrJob(db,a,hash(getCookie(req,"session")),idSchema.parse(adminOcrCancel[1]),b.reason));
  }
  if(method==="POST" && path==="/staff/admin/ocr/test-extract") {
    csrf(req);
    const a=actorRequired(actor);
    guard(Number(req.headers.get("content-length")??0)<=15_500_000,"BODY_TOO_LARGE","Test file exceeds 15 MB limit.",413);
    const form=await req.formData(),file=form.get("file")??form.get("photo");
    guard(file instanceof File,"FILE_INVALID","Choose an image or PDF file.",422);
    const providerKey=typeof form.get("provider_key")==="string" && String(form.get("provider_key")).trim()
      ? String(form.get("provider_key")).trim() : undefined;
    const bytes=Buffer.from(await file.arrayBuffer());
    const mime=file.type || (file.name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/png");
    return json(await transaction(db=>adminTestOcrExtract(db,a,hash(getCookie(req,"session")),{bytes,mime,provider_key:providerKey})));
  }

  // ---------- TASK-207A Multi-Merchant Stripe Instance Governance & Reconciliation Routes ----------
  if(method==="GET" && path==="/staff/admin/payments/merchants") {
    return json(await transaction(db=>listPaymentMerchantInstances(db,actorRequired(actor))));
  }
  const merchantImpact=path.match(/^\/staff\/admin\/payments\/merchants\/([a-f0-9-]{36})\/impact$/i);
  if(method==="GET" && merchantImpact) {
    return json(await transaction(db=>getMerchantInstanceImpact(db,actorRequired(actor),idSchema.parse(merchantImpact[1]))));
  }
  const merchantOblig=path.match(/^\/staff\/admin\/payments\/merchants\/([a-f0-9-]{36})\/obligations$/i);
  if(method==="GET" && merchantOblig) {
    const limit=url.searchParams.get("limit")?z.coerce.number().int().min(1).max(200).parse(url.searchParams.get("limit")):50;
    return json(await transaction(db=>listMerchantInstanceObligations(db,actorRequired(actor),idSchema.parse(merchantOblig[1]),limit)));
  }
  const merchantSecretSave=path.match(/^\/staff\/admin\/payments\/merchants\/([a-f0-9-]{36})\/secrets$/i);
  if(method==="POST" && merchantSecretSave) {
    return extraWrite(req,path,actor,saveMerchantSecretSchema,(db,a,b)=>
      saveMerchantInstanceSecret(db,a,hash(getCookie(req,"session")),idSchema.parse(merchantSecretSave[1]),b));
  }
  const merchantSecretRevoke=path.match(/^\/staff\/admin\/payments\/merchants\/([a-f0-9-]{36})\/secrets\/revoke$/i);
  if(method==="POST" && merchantSecretRevoke) {
    return extraWrite(req,path,actor,revokeMerchantSecretSchema,(db,a,b)=>
      revokeMerchantInstanceSecret(db,a,hash(getCookie(req,"session")),idSchema.parse(merchantSecretRevoke[1]),b));
  }
  const merchantTest=path.match(/^\/staff\/admin\/payments\/merchants\/([a-f0-9-]{36})\/test$/i);
  if(method==="POST" && merchantTest) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>
      testMerchantInstanceConnection(db,a,hash(getCookie(req,"session")),idSchema.parse(merchantTest[1])));
  }
  const merchantSwitch=path.match(/^\/staff\/admin\/payments\/merchants\/([a-f0-9-]{36})\/switch-primary$/i);
  if(method==="POST" && merchantSwitch) {
    return extraWrite(req,path,actor,switchPrimaryMerchantSchema,(db,a,b)=>
      switchPrimaryMerchantInstance(db,a,hash(getCookie(req,"session")),idSchema.parse(merchantSwitch[1]),b));
  }
  const merchantTransition=path.match(/^\/staff\/admin\/payments\/merchants\/([a-f0-9-]{36})\/transition$/i);
  if(method==="POST" && merchantTransition) {
    return extraWrite(req,path,actor,transitionPaymentMerchantSchema,(db,a,b)=>
      transitionPaymentMerchantStatus(db,a,hash(getCookie(req,"session")),idSchema.parse(merchantTransition[1]),b));
  }
  if(method==="GET" && path==="/staff/admin/payments/reconciliation-by-merchant") {
    const q=reconcileByMerchantFilterSchema.parse(Object.fromEntries([...url.searchParams].filter(([,v])=>v!=="")));
    return json(await transaction(db=>reconcileByMerchant(db,actorRequired(actor),q)));
  }
  if(method==="GET" && path==="/staff/admin/payments/reconciliation-by-merchant.csv") {
    const q=reconcileByMerchantFilterSchema.parse(Object.fromEntries([...url.searchParams].filter(([,v])=>v!=="")));
    const csv=await transaction(db=>reconcileByMerchantCsv(db,actorRequired(actor),q));
    return new Response(csv,{status:200,headers:{"content-type":"text/csv; charset=utf-8","content-disposition":'attachment; filename="qcwarehouse-merchant-reconciliation.csv"','cache-control':"no-store","x-content-type-options":"nosniff"}});
  }
  if(method==="POST" && path==="/staff/admin/payments/webhooks/purge-expired") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>purgeExpiredRawWebhookPayloads(db,a,hash(getCookie(req,"session"))));
  }

  // ---------- TASK-206 Structured Size Charts & Optional Purchase Materials ----------
  if(method==="GET" && path==="/me/size-charts") {
    const sg=url.searchParams.get("service_group_id")?idSchema.parse(url.searchParams.get("service_group_id")):undefined;
    const ord=url.searchParams.get("order_id")?idSchema.parse(url.searchParams.get("order_id")):undefined;
    const stRaw=url.searchParams.get("status");
    const st=stRaw?z.enum(["draft","confirmed","superseded","archived"]).parse(stRaw):undefined;
    return json(await transaction(db=>listCustomerSizeChartSpecs(db,actorRequired(actor),{service_group_id:sg,order_id:ord,status:st})));
  }
  const scDetail=path.match(/^\/me\/size-charts\/([a-f0-9-]{36})$/i);
  if(method==="GET" && scDetail) {
    return json(await transaction(db=>getSizeChartSpecDetail(db,actorRequired(actor),idSchema.parse(scDetail[1]))));
  }
  if(method==="POST" && path==="/me/size-charts") {
    return extraWrite(req,path,actor,createSizeChartDraftSchema,(db,a,b)=>createSizeChartDraft(db,a,b),201);
  }
  if(method==="PATCH" && scDetail) {
    return extraWrite(req,path,actor,updateSizeChartDraftSchema,(db,a,b)=>updateSizeChartDraft(db,a,idSchema.parse(scDetail[1]),b));
  }
  const scConfirm=path.match(/^\/me\/size-charts\/([a-f0-9-]{36})\/confirm$/i);
  if(method==="POST" && scConfirm) {
    return extraWrite(req,path,actor,confirmSizeChartSpecSchema,(db,a,b)=>confirmSizeChartSpec(db,a,idSchema.parse(scConfirm[1]),b));
  }
  const scRevise=path.match(/^\/me\/size-charts\/([a-f0-9-]{36})\/revise$/i);
  if(method==="POST" && scRevise) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>reviseSizeChartSpec(db,a,idSchema.parse(scRevise[1])),201);
  }
  if(method==="GET" && path==="/me/purchase-materials") {
    const sg=url.searchParams.get("service_group_id")?idSchema.parse(url.searchParams.get("service_group_id")):undefined;
    const ord=url.searchParams.get("order_id")?idSchema.parse(url.searchParams.get("order_id")):undefined;
    return json(await transaction(db=>listCustomerPurchaseMaterials(db,actorRequired(actor),{service_group_id:sg,order_id:ord})));
  }
  if(method==="POST" && path==="/me/purchase-materials") {
    return extraWrite(req,path,actor,attachPurchaseMaterialSchema,(db,a,b)=>attachPurchaseMaterial(db,a,b),201);
  }
  const pmConfirm=path.match(/^\/me\/purchase-materials\/([a-f0-9-]{36})\/confirm$/i);
  if(method==="POST" && pmConfirm) {
    return extraWrite(req,path,actor,confirmPurchaseMaterialSchema,(db,a,b)=>confirmPurchaseMaterial(db,a,idSchema.parse(pmConfirm[1]),b));
  }
  const staffMats=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/materials-and-specs$/i);
  if(method==="GET" && staffMats) {
    return json(await transaction(db=>staffListOrderMaterialsAndSpecs(db,actorRequired(actor),idSchema.parse(staffMats[1]))));
  }

  // ---------- TASK-194B & TASK-178 Admin Governance Routes ----------
  if(method==="GET" && path==="/staff/admin/notification-templates") {
    return json(await transaction(db=>listNotificationTemplates(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/notification-templates") {
    return extraWrite(req,path,actor,z.object({
      template_code:z.string().trim().min(2).max(80),
      locale:z.enum(["en-US","zh-CN"]),
      subject_template:z.string().trim().min(1).max(200),
      body_template:z.string().trim().min(1).max(2000),
      allowed_variables:z.array(z.enum(["ref","link"])).max(2).default(["ref","link"]),
    }),createNotificationTemplateDraft,201);
  }
  const tplPublish=path.match(/^\/staff\/admin\/notification-templates\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && tplPublish) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>publishNotificationTemplate(db,a,idSchema.parse(tplPublish[1]),hash(getCookie(req,"session"))));
  }
  if(method==="GET" && path==="/staff/admin/email-readiness") {
    return json(await transaction(db=>emailChannelReadiness(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/staff/admin/legal-entities") {
    return json(await transaction(db=>listLegalEntities(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/legal-entities") {
    return extraWrite(req,path,actor,legalEntityCreateSchema,(db,a,b)=>createLegalEntityDraft(db,a,b,hash(getCookie(req,"session"))),201);
  }
  const entityActivate=path.match(/^\/staff\/admin\/legal-entities\/([a-f0-9-]{36})\/activate$/i);
  if(method==="POST" && entityActivate) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>activateLegalEntity(db,a,idSchema.parse(entityActivate[1]),hash(getCookie(req,"session"))));
  }
  const entityRetire=path.match(/^\/staff\/admin\/legal-entities\/([a-f0-9-]{36})\/retire$/i);
  if(method==="POST" && entityRetire) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>retireLegalEntity(db,a,idSchema.parse(entityRetire[1]),hash(getCookie(req,"session"))));
  }
  if(method==="GET" && path==="/staff/admin/merchant-instances") {
    return json(await transaction(db=>listMerchantInstances(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/merchant-instances") {
    return extraWrite(req,path,actor,merchantInstanceCreateSchema,(db,a,b)=>createMerchantInstance(db,a,b,hash(getCookie(req,"session"))),201);
  }
  const merchantStatus=path.match(/^\/staff\/admin\/merchant-instances\/([a-f0-9-]{36})\/status$/i);
  if(method==="POST" && merchantStatus) {
    return extraWrite(req,path,actor,merchantInstanceStatusSchema,(db,a,b)=>transitionMerchantInstanceStatus(db,a,idSchema.parse(merchantStatus[1]),b,hash(getCookie(req,"session"))));
  }
  if(method==="GET" && path==="/staff/admin/setup") {
    return privateJson(await transaction(db=>openingSetup(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/bootstrap") {
    csrf(req,"origin_only");
    guard(!actor && !url.search, "FORBIDDEN", "Owner setup requires a dedicated installation session.",403);
    guard(req.headers.get("content-type")?.split(";")[0]==="application/json","INVALID_REQUEST","Use JSON.",422);
    const body=z.discriminatedUnion("action",[startOwnerSchema,finishOwnerSchema]).parse(await input(req));
    if(body.action==="begin") {
      const result=await transaction(db=>startOwnerSetup(db,body));
      const ttl=Math.max(1,Math.min(900,Math.ceil((Date.parse(result.expires)-Date.now())/1000)));
      return privateJson({expires:result.expires,totp_secret_hex:result.secret},200,[
        cookie("qcw_owner_setup",result.browser,ttl),csrfCookie(csrfTokenFor(result.browser),ttl)]);
    }
    const browser=getCookie(req,"qcw_owner_setup");
    guard(browser && verifyCsrfToken(browser,req.headers.get("x-csrf-token")??""),"CSRF_INVALID","Return to the authorized browser.",403);
    const result=await transaction(db=>completeOwnerSetup(db,browser,body));
    if(result.state==="denied") {
      return privateJson({error:{code:result.revoked?"OWNER_BOOTSTRAP_CLOSED":"INVALID_TOTP_CODE",message:"Authenticator verification failed."}},
        result.revoked?403:422,result.revoked?[cookie("qcw_owner_setup","",0),csrfCookie("",0)]:[]);
    }
    return privateJson({state:result.state,recovery_codes:result.recovery_codes},201,
      [...authResult(result),cookie("qcw_owner_setup","",0)]);
  }
  if(method==="GET" && path==="/staff/admin/opening-readiness") {
    return json(await transaction(db=>evaluateOpeningReadinessMatrix(db,actorRequired(actor))));
  }

  // ---------- TASK-179 & TASK-180 Staff Security Lifecycle & Dynamic RBAC ----------
  if(method==="GET" && path==="/staff/invitations/preview") {
    const tokenParam=new URL(req.url).searchParams.get("token")??"";
    return json(await transaction(db=>previewStaffInvitation(db,tokenParam)));
  }
  if(method==="POST" && path==="/staff/invitations/start-mfa") {
    csrf(req,"origin_only");
    const data=z.object({token:z.string().trim().min(16).max(256)}).parse(await input(req));
    return json(await transaction(db=>startStaffInvitationMfa(db,data.token)));
  }
  if(method==="POST" && path==="/staff/invitations/accept") {
    csrf(req,"origin_only");
    const data=staffAcceptInviteSchema.parse(await input(req));
    return json(await transaction(db=>acceptStaffInvitation(db,data)));
  }
  if(method==="GET" && path==="/staff/admin/employees") {
    return json(await transaction(db=>listStaffDirectory(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/employees") {
    return extraWrite(req,path,actor,staffInviteSchema,(db,a,b)=>createAndInviteStaff(db,a,b,hash(getCookie(req,"session"))),201);
  }
  const staffEmpDetail=path.match(/^\/staff\/admin\/employees\/([a-f0-9-]{36})$/i);
  if(method==="GET" && staffEmpDetail) {
    return json(await transaction(db=>getStaffDetail(db,actorRequired(actor),idSchema.parse(staffEmpDetail[1]))));
  }
  const staffEmpResend=path.match(/^\/staff\/admin\/employees\/([a-f0-9-]{36})\/invitations\/resend$/i);
  if(method==="POST" && staffEmpResend) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>resendStaffInvitation(db,a,idSchema.parse(staffEmpResend[1]),hash(getCookie(req,"session"))));
  }
  const staffEmpRevokeInv=path.match(/^\/staff\/admin\/employees\/([a-f0-9-]{36})\/invitations\/revoke$/i);
  if(method==="POST" && staffEmpRevokeInv) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>revokeStaffInvitation(db,a,idSchema.parse(staffEmpRevokeInv[1]),hash(getCookie(req,"session"))));
  }
  const staffEmpRevokeSess=path.match(/^\/staff\/admin\/employees\/([a-f0-9-]{36})\/revoke-sessions$/i);
  if(method==="POST" && staffEmpRevokeSess) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(4).max(500).default("Administrator revocation")}),
      (db,a,b)=>revokeAllStaffSessions(db,a,idSchema.parse(staffEmpRevokeSess[1]),b.reason,hash(getCookie(req,"session"))));
  }
  const staffEmpOffboard=path.match(/^\/staff\/admin\/employees\/([a-f0-9-]{36})\/offboard$/i);
  if(method==="POST" && staffEmpOffboard) {
    return extraWrite(req,path,actor,staffOffboardSchema,(db,a,b)=>offboardStaffAccount(db,a,idSchema.parse(staffEmpOffboard[1]),b,hash(getCookie(req,"session"))));
  }
  if(method==="GET" && path==="/staff/admin/rbac/roles") {
    return json(await transaction(db=>listRbacRoles(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/rbac/roles") {
    return handleLegacyRbacWrite(req,path,actor,"create");
  }
  const rbacImpact=path.match(/^\/staff\/admin\/rbac\/roles\/([a-f0-9-]{36})\/impact$/i);
  if(method==="GET" && rbacImpact) {
    return json(await transaction(db=>previewRbacRoleImpact(db,actorRequired(actor),idSchema.parse(rbacImpact[1]))));
  }
  const rbacRevisionRoute = path.match(/^\/staff\/admin\/rbac\/roles\/([a-f0-9-]{36})\/revisions(?:\/([a-f0-9-]{36})\/decision)?$/i);
  if (method==="POST" && rbacRevisionRoute) return handleRbacRevision(req,actor,rbacRevisionRoute);
  const rbacPublish=path.match(/^\/staff\/admin\/rbac\/roles\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && rbacPublish) {
    return handleLegacyRbacWrite(req,path,actor,"publish",rbacPublish[1]);
  }
  const rbacArchive=path.match(/^\/staff\/admin\/rbac\/roles\/([a-f0-9-]{36})\/archive$/i);
  if(method==="POST" && rbacArchive) {
    return handleLegacyRbacWrite(req,path,actor,"archive",rbacArchive[1]);
  }
  if(method==="POST" && path==="/staff/admin/rbac/assignments") {
    return handleLegacyRbacWrite(req,path,actor,"assign");
  }
  if(method==="DELETE" && path==="/staff/admin/rbac/assignments") {
    return handleLegacyRbacWrite(req,path,actor,"remove");
  }
  if(method==="GET" && path==="/staff/me/effective-permissions") {
    return json(await transaction(db=>computeEffectiveStaffPermissions(db,actorRequired(actor))));
  }

  if(method==="GET" && path==="/regions/overview") {
    return json(await transaction(db=>getActiveRegionOverview(db)));
  }
  if(method==="GET" && path==="/regions/children") {
    const q=new URL(req.url).searchParams;
    const parsed=regionChildrenQuerySchema.parse({
      version_id:q.get("version_id")??undefined,
      parent_id:q.get("parent_id")??undefined,
      level:q.get("level")??undefined,
      limit:q.get("limit")??undefined,
      offset:q.get("offset")??undefined,
    });
    return json(await transaction(db=>listRegionChildren(db,parsed)));
  }
  if(method==="GET" && path==="/regions/search") {
    const q=new URL(req.url).searchParams;
    const parsed=regionSearchQuerySchema.parse({
      q:q.get("q")??"",
      version_id:q.get("version_id")??undefined,
      level:q.get("level")??undefined,
      market_scope:q.get("market_scope")??undefined,
      limit:q.get("limit")??undefined,
    });
    return json(await transaction(db=>searchRegions(db,parsed)));
  }
  const regionDetailMatch=path.match(/^\/regions\/([a-f0-9-]{36})$/i);
  if(method==="GET" && regionDetailMatch) {
    return json(await transaction(db=>getRegionDetail(db,idSchema.parse(regionDetailMatch[1]))));
  }
  if(method==="POST" && path==="/regions/validate-path") {
    csrf(req,"origin_only");
    const body=regionPathValidateSchema.parse(await input(req));
    return json(await transaction(db=>validateRegionPath(db,body)));
  }
  if(method==="POST" && path==="/addresses/parse") {
    csrf(req,"origin_only");
    actorRequired(actor);
    const body=parseChineseAddressSchema.parse(await input(req));
    return json(await transaction(db=>parseChineseAddress(db,body)));
  }
  if(method==="POST" && path==="/addresses/snapshots") {
    return extraWrite(req,path,actor,createAddressSnapshotSchema,(db,a,b)=>createAddressSnapshot(db,a,b),201);
  }
  const addressSnapMatch=path.match(/^\/addresses\/snapshots\/([a-f0-9-]{36})$/i);
  if(method==="GET" && addressSnapMatch) {
    return json(await transaction(db=>getAddressSnapshot(db,actorRequired(actor),idSchema.parse(addressSnapMatch[1]))));
  }
  if(method==="GET" && path==="/staff/admin/regions/versions") {
    return json(await transaction(db=>listRegionDatasetVersions(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/regions/import") {
    csrf(req);
    const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key")), sessionHash=hash(getCookie(req,"session"));
    // Unlike ordinary API forms, the licensed national dataset includes every township.
    // Admit and rate-limit before consuming its stream. Scope remains the existing POST path.
    await transaction(db=>admitRegionImport(db,a,sessionHash));
    const body=await readRegionImport(req);
    return json(await transaction(db=>idempotent(db,a.id+":"+path,key,body,
      ()=>importRegionDatasetDraft(db,a,body,sessionHash))),201);
  }
  if(method==="POST" && path==="/staff/admin/regions/seed-bundled") {
    csrf(req);
    const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key")), sessionHash=hash(getCookie(req,"session"));
    return json(await transaction(async db=>{
      await admitRegionImport(db,a,sessionHash);
      return idempotent(db,a.id+":"+path,key,{includeTownships:true},async()=>{
        const res=await seedAuthoritativeChinaRegions(db,{includeTownships:true,startedByUserId:a.id});
        await audit(db,a,"region_bundled_dataset_seeded","region_dataset_versions",res.version_id,res);
        return res;
      });
    }),201);
  }
  const regionPubMatch=path.match(/^\/staff\/admin\/regions\/versions\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && regionPubMatch) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(4).max(500)}),
      (db,a,b)=>publishRegionDatasetVersion(db,a,idSchema.parse(regionPubMatch[1]),b.reason,hash(getCookie(req,"session"))));
  }
  const regionRollMatch=path.match(/^\/staff\/admin\/regions\/versions\/([a-f0-9-]{36})\/rollback$/i);
  if(method==="POST" && regionRollMatch) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(4).max(500)}),
      (db,a,b)=>rollbackRegionDatasetVersion(db,a,idSchema.parse(regionRollMatch[1]),b.reason,hash(getCookie(req,"session"))));
  }
  if(method==="POST" && path==="/staff/admin/regions/aliases") {
    return extraWrite(req,path,actor,regionAliasCreateSchema,(db,a,b)=>createRegionAlias(db,a,b,hash(getCookie(req,"session"))),201);
  }
  const aliasRevokeMatch=path.match(/^\/staff\/admin\/regions\/aliases\/([a-f0-9-]{36})\/revoke$/i);
  if(method==="POST" && aliasRevokeMatch) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>revokeRegionAlias(db,a,idSchema.parse(aliasRevokeMatch[1]),hash(getCookie(req,"session"))));
  }

  // ---------- TASK-182 Self-Operated Warehouses & Inventory Master ----------
  if(method==="GET" && path==="/staff/warehouses") {
    return json(await transaction(db=>listWarehouses(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/warehouses") {
    return extraWrite(req,path,actor,warehouseCreateSchema,(db,a,b)=>createWarehouse(db,a,b,hash(getCookie(req,"session"))),201);
  }
  const whDetail=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})$/i);
  if(method==="GET" && whDetail) {
    return json(await transaction(db=>getWarehouseDetail(db,actorRequired(actor),idSchema.parse(whDetail[1]))));
  }
  const whControls=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/controls$/i);
  if(method==="PATCH" && whControls) {
    return extraWrite(req,path,actor,warehouseControlsSchema,(db,a,b)=>updateWarehouseControls(db,a,idSchema.parse(whControls[1]),b,hash(getCookie(req,"session"))));
  }
  const whImpact=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/archive-impact$/i);
  if(method==="GET" && whImpact) {
    return json(await transaction(db=>previewWarehouseDeactivationImpact(db,actorRequired(actor),idSchema.parse(whImpact[1]))));
  }
  const whArchive=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/archive$/i);
  if(method==="POST" && whArchive) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(4).max(500)}),
      (db,a,b)=>archiveWarehouse(db,a,idSchema.parse(whArchive[1]),b.reason,hash(getCookie(req,"session"))));
  }
  const whZones=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/zones$/i);
  if(method==="POST" && whZones) {
    return extraWrite(req,path,actor,warehouseZoneCreateSchema,(db,a,b)=>createWarehouseZone(db,a,idSchema.parse(whZones[1]),b),201);
  }
  const whBinsBatch=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/bins\/batch$/i);
  if(method==="POST" && whBinsBatch) {
    return extraWrite(req,path,actor,warehouseBinBatchSchema,(db,a,b)=>batchCreateWarehouseBins(db,a,idSchema.parse(whBinsBatch[1]),b),201);
  }
  const binGov=path.match(/^\/staff\/warehouse-bins\/([a-f0-9-]{36})$/i);
  if(method==="PATCH" && binGov) {
    return extraWrite(req,path,actor,binGovernanceSchema,(db,a,b)=>updateBinGovernance(db,a,idSchema.parse(binGov[1]),b));
  }
  if(method==="POST" && path==="/staff/warehouse-reservations") {
    return extraWrite(req,path,actor,locationReserveSchema,(db,a,b)=>reserveLocationSpace(db,a,b),201);
  }
  const resRelease=path.match(/^\/staff\/warehouse-reservations\/([a-f0-9-]{36})\/release$/i);
  if(method==="POST" && resRelease) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>releaseLocationReservation(db,a,idSchema.parse(resRelease[1])));
  }
  const whRecommend=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/bins\/recommend$/i);
  if(method==="GET" && whRecommend) {
    const a=actorRequired(actor);
    role(a,"super_admin","warehouse_admin","receiver","inspector");
    const sp=new URL(req.url).searchParams;
    const q=recommendLocationsQuerySchema.parse({
      zone_type:sp.get("zone_type")??undefined,
      min_free_units:sp.get("min_free_units")??undefined,
      limit:sp.get("limit")??undefined,
    });
    return json(await transaction(db=>recommendEmptyLocations(db,a,idSchema.parse(whRecommend[1]),q)));
  }
  const whContainers=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/containers$/i);
  if(method==="POST" && whContainers) {
    return extraWrite(req,path,actor,containerCreateSchema,(db,a,b)=>createWarehouseContainer(db,a,idSchema.parse(whContainers[1]),b),201);
  }
  const containerMove=path.match(/^\/staff\/warehouse-containers\/([a-f0-9-]{36})\/move$/i);
  if(method==="POST" && containerMove) {
    return extraWrite(req,path,actor,containerMoveSchema,(db,a,b)=>moveOrNestContainer(db,a,idSchema.parse(containerMove[1]),b));
  }
  if(method==="POST" && path==="/staff/warehouse-transfers") {
    return extraWrite(req,path,actor,transferDispatchSchema,(db,a,b)=>createAndDispatchTransfer(db,a,b),201);
  }
  const transferReceive=path.match(/^\/staff\/warehouse-transfers\/([a-f0-9-]{36})\/receive$/i);
  if(method==="POST" && transferReceive) {
    return extraWrite(req,path,actor,transferReceiveSchema,(db,a,b)=>receiveWarehouseTransfer(db,a,idSchema.parse(transferReceive[1]),b));
  }
  const whConsumables=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/consumables$/i);
  if(method==="GET" && whConsumables) {
    return json(await transaction(db=>listPackagingConsumables(db,actorRequired(actor),idSchema.parse(whConsumables[1]))));
  }
  if(method==="POST" && whConsumables) {
    return extraWrite(req,path,actor,consumableCreateSchema,(db,a,b)=>createPackagingConsumable(db,a,idSchema.parse(whConsumables[1]),b),201);
  }
  const consumableAdjust=path.match(/^\/staff\/warehouse-consumables\/([a-f0-9-]{36})\/adjust$/i);
  if(method==="POST" && consumableAdjust) {
    return extraWrite(req,path,actor,consumableAdjustSchema,(db,a,b)=>adjustConsumableStock(db,a,idSchema.parse(consumableAdjust[1]),b));
  }

  // ---------- TASK-183 Workstations, Device Authorization & Inspector Skills ----------
  if(method==="GET" && path==="/staff/workstations") {
    const a=actorRequired(actor);
    role(a,"receiver","inspector","reviewer","warehouse_admin","super_admin");
    const wh=new URL(req.url).searchParams.get("warehouse_id")??undefined;
    return json(await transaction(db=>listWorkstations(db,a,wh)));
  }
  if(method==="POST" && path==="/staff/workstations") {
    return extraWrite(req,path,actor,workstationCreateSchema,(db,a,b)=>createWorkstation(db,a,b),201);
  }
  const wsStatus=path.match(/^\/staff\/workstations\/([a-f0-9-]{36})\/status$/i);
  if(method==="PATCH" && wsStatus) {
    return extraWrite(req,path,actor,workstationStatusSchema,(db,a,b)=>updateWorkstationStatus(db,a,idSchema.parse(wsStatus[1]),b));
  }
  if(method==="GET" && path==="/staff/workstations/sellability-check") {
    const a=actorRequired(actor);
    role(a,"receiver","inspector","reviewer","warehouse_admin","super_admin");
    const sp=new URL(req.url).searchParams;
    const q=sellabilityQuerySchema.parse({
      warehouse_id:sp.get("warehouse_id"),
      required_device_roles:sp.get("required_device_roles")??undefined,
      required_skill_code:sp.get("required_skill_code")??undefined,
    });
    return json(await transaction(db=>evaluateServiceSellability(db,a,q)));
  }
  if(method==="GET" && path==="/staff/device-access-policies") {
    const a=actorRequired(actor);
    role(a,"receiver","inspector","reviewer","warehouse_admin","super_admin");
    const wh=new URL(req.url).searchParams.get("warehouse_id")??undefined;
    return json(await transaction(db=>getDeviceAccessPolicy(db,a,wh)));
  }
  if(method==="PUT" && path==="/staff/device-access-policies") {
    return extraWrite(req,path,actor,deviceAccessPolicySchema,(db,a,b)=>setDeviceAccessPolicy(db,a,b));
  }
  if(method==="GET" && path==="/staff/devices") {
    const a=actorRequired(actor);
    role(a,"receiver","inspector","reviewer","warehouse_admin","super_admin");
    const wh=new URL(req.url).searchParams.get("warehouse_id")??undefined;
    return json(await transaction(db=>listDevices(db,a,wh)));
  }
  if(method==="POST" && path==="/staff/devices/preregister") {
    return extraWrite(req,path,actor,devicePreregisterSchema,(db,a,b)=>preregisterDevice(db,a,b),201);
  }
  if(method==="GET" && path==="/staff/device-requests") {
    const a=actorRequired(actor);
    role(a,"receiver","inspector","reviewer","warehouse_admin","super_admin");
    const wh=new URL(req.url).searchParams.get("warehouse_id")??undefined;
    return json(await transaction(db=>listDeviceAuthRequests(db,a,wh)));
  }
  if(method==="POST" && path==="/staff/device-requests") {
    return extraWrite(req,path,actor,deviceRequestSchema,(db,a,b)=>requestDeviceAuthorization(db,a,b),201);
  }
  const devReqDecide=path.match(/^\/staff\/device-requests\/([a-f0-9-]{36})\/decide$/i);
  if(method==="POST" && devReqDecide) {
    csrf(req);
    const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key"));
    const decision=deviceDecisionSchema.parse(await input(req)), requestId=idSchema.parse(devReqDecide[1]);
    // Device bootstrap material is delivered once and must never enter extraWrite's cached JSON.
    return json(await transaction(db=>decideDeviceAuthorization(db,a,requestId,decision,hash(getCookie(req,"session")),key)));
  }
  const devRevoke=path.match(/^\/staff\/devices\/([a-f0-9-]{36})\/revoke$/i);
  if(method==="POST" && devRevoke) {
    return extraWrite(req,path,actor,deviceRevokeSchema,(db,a,b)=>revokeDevice(db,a,idSchema.parse(devRevoke[1]),b));
  }
  if(method==="POST" && path==="/devices/heartbeat") {
    const data=deviceHeartbeatSchema.parse(await input(req));
    return json(await transaction(db=>deviceHeartbeat(db,data)));
  }
  const devLease=path.match(/^\/staff\/devices\/([a-f0-9-]{36})\/leases$/i);
  if(method==="POST" && devLease) {
    return staffControlWrite(req,path,actor,deviceLeaseClaimSchema,(db,a,b)=>claimDeviceLease(db,a,idSchema.parse(devLease[1]),b),201);
  }
  const leaseRelease=path.match(/^\/staff\/device-leases\/([a-f0-9-]{36})\/release$/i);
  if(method==="POST" && leaseRelease) {
    return staffControlWrite(req,path,actor,z.object({}),(db,a)=>releaseDeviceLease(db,a,idSchema.parse(leaseRelease[1])));
  }
  const devCalibration=path.match(/^\/staff\/devices\/([a-f0-9-]{36})\/calibration$/i);
  if(method==="POST" && devCalibration) {
    return extraWrite(req,path,actor,deviceCalibrationOrFaultSchema,(db,a,b)=>recordDeviceCalibrationOrFault(db,a,idSchema.parse(devCalibration[1]),b),201);
  }
  if(method==="GET" && path==="/staff/inspector-skills") {
    const a=actorRequired(actor);
    role(a,"receiver","inspector","reviewer","warehouse_admin","super_admin");
    const uid=new URL(req.url).searchParams.get("user_id")??undefined;
    return json(await transaction(db=>listInspectorSkills(db,a,uid)));
  }
  if(method==="PUT" && path==="/staff/inspector-skills") {
    return extraWrite(req,path,actor,skillGrantSchema,(db,a,b)=>grantOrUpdateSkill(db,a,b));
  }
  const skillRevoke=path.match(/^\/staff\/inspector-skills\/([a-f0-9-]{36})\/revoke$/i);
  if(method==="POST" && skillRevoke) {
    return extraWrite(req,path,actor,skillRevokeSchema,(db,a,b)=>revokeSkillGrant(db,a,idSchema.parse(skillRevoke[1]),b));
  }
  if(method==="GET" && path==="/staff/me/notifications") {
    const q=staffNotificationQuerySchema.parse({
      unread:url.searchParams.get("unread"),
      category:url.searchParams.get("category")??"all",
      before:url.searchParams.get("before"),
    });
    return json(await transaction(db=>listStaffInbox(db,actorRequired(actor),q)));
  }
  const staffNotifDetail=path.match(/^\/staff\/me\/notifications\/([a-f0-9-]{36})$/i);
  if(method==="GET" && staffNotifDetail) {
    return json(await transaction(db=>getStaffNotificationDetail(db,actorRequired(actor),idSchema.parse(staffNotifDetail[1]))));
  }
  if(method==="POST" && path==="/staff/me/notifications/read-all") {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>markAllStaffInboxRead(db,a));
  }
  const staffNotifRead=path.match(/^\/staff\/me\/notifications\/([a-f0-9-]{36})\/read$/i);
  if(method==="POST" && staffNotifRead) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>markStaffInboxRead(db,a,idSchema.parse(staffNotifRead[1])));
  }
  if(method==="GET" && path==="/staff/admin/communications/history") {
    const sp=url.searchParams;
    const q=adminCommunicationHistoryQuerySchema.parse({
      channel:sp.get("channel")??"all",
      state:sp.get("state")??undefined,
      event_type:sp.get("event_type")??undefined,
      recipient_user_id:sp.get("recipient_user_id")??undefined,
      entity_type:sp.get("entity_type")??undefined,
      q:sp.get("q")??undefined,
      include_test:sp.get("include_test")??"1",
      page:sp.get("page")??1,
    });
    return json(await transaction(db=>listAdminCommunicationHistory(db,actorRequired(actor),q)));
  }
  const commDetail=path.match(/^\/staff\/admin\/communications\/([a-f0-9-]{36})$/i);
  if(method==="GET" && commDetail) {
    return json(await transaction(db=>getAdminCommunicationDetail(db,actorRequired(actor),idSchema.parse(commDetail[1]))));
  }
  if(method==="POST" && path==="/staff/admin/communications/reconcile-legacy") {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>runLegacyReconciliation(db,a));
  }

  // PKG-10 Wave 68 (TASK-231 · E574–E579) Complete Notification Center & Meta WhatsApp Cloud API Adapter
  if(method==="GET" && path==="/staff/admin/notifications/overview") {
    return json(await transaction(db=>getAdminNotificationCenterOverview(db,actorRequired(actor))));
  }
  if(path==="/staff/admin/notifications/rules") {
    if(method==="GET") return json(await transaction(db=>listNotificationAutomationRules(db,actorRequired(actor),hash(getCookie(req,"session")??""))));
    if(method==="POST") return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createNotificationAutomationRuleDraft(db,a,b),201);
  }
  const publishRuleRoute=path.match(/^\/staff\/admin\/notifications\/rules\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && publishRuleRoute) {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>publishNotificationAutomationRule(db,a,idSchema.parse(publishRuleRoute[1]),hash(getCookie(req,"session")??"")));
  }
  if(path==="/staff/admin/notifications/campaigns") {
    if(method==="GET") return json(await transaction(db=>listNotificationCampaigns(db,actorRequired(actor))));
    if(method==="POST") return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createOrPreviewNotificationCampaign(db,a,b),201);
  }
  const publishCampaignRoute=path.match(/^\/staff\/admin\/notifications\/campaigns\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && publishCampaignRoute) {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>publishOrScheduleNotificationCampaign(db,a,idSchema.parse(publishCampaignRoute[1]),hash(getCookie(req,"session")??"")));
  }
  const cancelCampaignRoute=path.match(/^\/staff\/admin\/notifications\/campaigns\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && cancelCampaignRoute) {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>cancelNotificationCampaign(db,a,idSchema.parse(cancelCampaignRoute[1])));
  }
  const retractMasterRoute=path.match(/^\/staff\/admin\/notifications\/([a-f0-9-]{36})\/retract$/i);
  if(method==="POST" && retractMasterRoute) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>retractInAppNotification(db,a,idSchema.parse(retractMasterRoute[1]),b));
  }
  const correctMasterRoute=path.match(/^\/staff\/admin\/notifications\/([a-f0-9-]{36})\/correct$/i);
  if(method==="POST" && correctMasterRoute) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>sendCorrectionNotification(db,a,idSchema.parse(correctMasterRoute[1]),b,hash(getCookie(req,"session")??"")));
  }
  const retryDeliveryRoute=path.match(/^\/staff\/admin\/notifications\/deliveries\/([a-f0-9-]{36})\/retry$/i);
  if(method==="POST" && retryDeliveryRoute) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>retryNotificationChannelDelivery(db,a,idSchema.parse(retryDeliveryRoute[1]),b,hash(getCookie(req,"session")??"")));
  }
  if(path==="/staff/admin/whatsapp/config") {
    if(method==="GET") return json(await transaction(db=>getWhatsAppChannelConfig(db,actorRequired(actor))));
    if(method==="PUT") return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>updateWhatsAppChannelConfig(db,a,b,hash(getCookie(req,"session")??"")));
  }
  if(method==="POST" && path==="/staff/admin/whatsapp/secrets") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>saveWhatsAppChannelSecret(db,a,b,hash(getCookie(req,"session")??"")),201);
  }
  if(method==="POST" && path==="/staff/admin/whatsapp/templates") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>upsertWhatsAppApprovedTemplate(db,a,b,hash(getCookie(req,"session")??"")),201);
  }

  // ---------- TASK-184 Scheduling, Dispatch, Task Leases, Handovers & Late-Evidence Quarantine ----------
  if(method==="GET" && path==="/staff/dispatch/shift-handover") {
    const a=actorRequired(actor),params=new URL(req.url).searchParams;
    return privateJson(await transaction(db=>shiftHandover(db,a,params)));
  }
  const recoverUpload=path.match(/^\/staff\/dispatch\/shift-handover\/uploads\/([a-f0-9-]{36})\/recover$/i);
  if(method==="POST" && recoverUpload) {
    csrf(req);
    const a=actorRequired(actor),id=idSchema.parse(recoverUpload[1]),data=recoveryUploadSchema.parse(await input(req));
    idSchema.parse(req.headers.get("idempotency-key"));
    // The frozen queue key identifies the file. Never cache a signed upload URL.
    return privateJson(await transaction(db=>authorizeShiftRecovery(db,a,id,data)),201);
  }
  if(method==="GET" && path==="/staff/shifts") {
    const a=actorRequired(actor);
    role(a,"receiver","inspector","reviewer","warehouse_admin","super_admin");
    const sp=new URL(req.url).searchParams;
    return json(await transaction(db=>listStaffShifts(db,a,{
      warehouse_id:sp.get("warehouse_id")??undefined,
      shift_date:sp.get("shift_date")??undefined,
      user_id:sp.get("user_id")??undefined,
    })));
  }
  if(method==="PUT" && path==="/staff/shifts") {
    return extraWrite(req,path,actor,staffShiftUpsertSchema,(db,a,b)=>upsertStaffShift(db,a,b));
  }
  const shiftStatus=path.match(/^\/staff\/shifts\/([a-f0-9-]{36})\/status$/i);
  if(method==="PATCH" && shiftStatus) {
    return extraWrite(req,path,actor,staffShiftStatusSchema,(db,a,b)=>updateStaffShiftStatus(db,a,idSchema.parse(shiftStatus[1]),b));
  }
  if(method==="GET" && path==="/staff/dispatch/work-items") {
    const a=actorRequired(actor);
    role(a,"receiver","inspector","reviewer","warehouse_admin","super_admin");
    const sp=new URL(req.url).searchParams;
    return json(await transaction(db=>listDispatchWorkItems(db,a,{
      warehouse_id:sp.get("warehouse_id")??undefined,
      task_domain:sp.get("task_domain")??undefined,
      dispatch_status:sp.get("dispatch_status")??undefined,
      assignee_id:sp.get("assignee_id")??undefined,
    })));
  }
  if(method==="POST" && path==="/staff/dispatch/work-items") {
    return extraWrite(req,path,actor,workItemRegisterSchema,(db,a,b)=>registerDispatchWorkItem(db,a,b),201);
  }
  const wiAssign=path.match(/^\/staff\/dispatch\/work-items\/([a-f0-9-]{36})\/assign$/i);
  if(method==="POST" && wiAssign) {
    return extraWrite(req,path,actor,workItemAssignSchema,(db,a,b)=>assignWorkItem(db,a,idSchema.parse(wiAssign[1]),b));
  }
  const wiLease=path.match(/^\/staff\/dispatch\/work-items\/([a-f0-9-]{36})\/leases$/i);
  if(method==="POST" && wiLease) {
    return staffControlWrite(req,path,actor,taskLeaseClaimSchema,(db,a,b)=>claimTaskLease(db,a,idSchema.parse(wiLease[1]),b),201);
  }
  const wiPause=path.match(/^\/staff\/dispatch\/work-items\/([a-f0-9-]{36})\/pause$/i);
  if(method==="POST" && wiPause) {
    return extraWrite(req,path,actor,workItemPauseSchema,(db,a,b)=>pauseWorkItem(db,a,idSchema.parse(wiPause[1]),b));
  }
  const wiResume=path.match(/^\/staff\/dispatch\/work-items\/([a-f0-9-]{36})\/resume$/i);
  if(method==="POST" && wiResume) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>resumeWorkItem(db,a,idSchema.parse(wiResume[1])));
  }
  const wiHandover=path.match(/^\/staff\/dispatch\/work-items\/([a-f0-9-]{36})\/handovers$/i);
  if(method==="POST" && wiHandover) {
    return extraWrite(req,path,actor,handoverInitiateSchema,(db,a,b)=>initiateTaskHandover(db,a,idSchema.parse(wiHandover[1]),b),201);
  }
  const hoAccept=path.match(/^\/staff\/dispatch\/handovers\/([a-f0-9-]{36})\/accept$/i);
  if(method==="POST" && hoAccept) {
    return extraWrite(req,path,actor,handoverAcceptSchema,(db,a,b)=>acceptTaskHandover(db,a,idSchema.parse(hoAccept[1]),b));
  }
  const hoCancel=path.match(/^\/staff\/dispatch\/handovers\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && hoCancel) {
    return extraWrite(req,path,actor,handoverCancelSchema,(db,a,b)=>cancelTaskHandover(db,a,idSchema.parse(hoCancel[1]),b));
  }
  const staffRevokeLeases=path.match(/^\/staff\/dispatch\/staff\/([a-f0-9-]{36})\/revoke-leases$/i);
  if(method==="POST" && staffRevokeLeases) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(500)}),(db,a,b)=>revokeStaffActiveLeases(db,a,idSchema.parse(staffRevokeLeases[1]),b.reason));
  }
  if(method==="POST" && path==="/staff/dispatch/evidence-submit") {
    csrf(req);
    const a=actorRequired(actor);
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const data=evidenceSubmitWithLeaseSchema.parse(await input(req));
    const result=await staffControlOnce(req,path,a,key,data,db=>submitEvidenceWithLease(db,a,data)) as {quarantined?:boolean};
    return json(result,result.quarantined?202:200);
  }
  if(method==="GET" && path==="/staff/dispatch/quarantined-evidence") {
    const a=actorRequired(actor);
    role(a,"warehouse_admin","super_admin","reviewer");
    const wi=new URL(req.url).searchParams.get("work_item_id")??undefined;
    return json(await transaction(db=>listQuarantinedEvidence(db,a,wi)));
  }
  const qResolve=path.match(/^\/staff\/dispatch\/quarantined-evidence\/([a-f0-9-]{36})\/resolve$/i);
  if(method==="POST" && qResolve) {
    return extraWrite(req,path,actor,quarantineResolveSchema,(db,a,b)=>resolveQuarantinedEvidence(db,a,idSchema.parse(qResolve[1]),b));
  }

  const storageHandled = await handleStorageRoutes(req, path, actor);
  if (storageHandled) return storageHandled;

  // ---------- TASK-187 Capture Evidence & Media Contract ----------
  if(method==="POST" && path==="/staff/capture/commands") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=issueCaptureCommandSchema.parse(await input(req));
    const res=await staffControlOnce(req,path,a,key,data,db=>issueCaptureCommand(db,a,data)) as {replayed?:boolean};
    return json(res,res.replayed?200:201);
  }
  const cmdCancel=path.match(/^\/staff\/capture\/commands\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && cmdCancel) {
    return staffControlWrite(req,path,actor,cancelCaptureCommandSchema,(db,a,b)=>cancelCaptureCommand(db,a,idSchema.parse(cmdCancel[1]),b));
  }
  if(method==="POST" && path==="/evidence/uploads/authorize") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=authorizeEvidenceUploadSchema.parse(await input(req));
    const res=await transaction(db=>idempotent(db,a.id+":"+path,key,data,()=>authorizeEvidenceUpload(db,a,data))) as {replayed?:boolean};
    return json(res,res.replayed?200:201);
  }
  const evComplete=path.match(/^\/evidence\/([a-f0-9-]{36})\/complete$/i);
  if(method==="POST" && evComplete) {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=completeStorageUploadSchema.parse(await input(req));
    const eid=idSchema.parse(evComplete[1]);
    const res=await transaction(db=>idempotent(db,a.id+":"+path,key,data,()=>completeEvidenceUpload(db,a,eid,data))) as {quarantined?:boolean;late_quarantined?:boolean};
    return json(res,res.quarantined?(res.late_quarantined?202:422):200);
  }
  const evRetry=path.match(/^\/evidence\/([a-f0-9-]{36})\/retry-processing$/i);
  if(method==="POST" && evRetry) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>retryMediaProcessingJob(db,a,idSchema.parse(evRetry[1])));
  }
  const evLinks=path.match(/^\/staff\/evidence\/([a-f0-9-]{36})\/links$/i);
  if(method==="POST" && evLinks) {
    return extraWrite(req,path,actor,linkEvidenceSchema,(db,a,b)=>linkEvidenceToEntity(db,a,idSchema.parse(evLinks[1]),b),201);
  }
  const evResolve=path.match(/^\/staff\/evidence\/([a-f0-9-]{36})\/resolve-quarantine$/i);
  if(method==="POST" && evResolve) {
    return extraWrite(req,path,actor,resolveQuarantineEvidenceSchema,(db,a,b)=>resolveQuarantinedEvidenceRecord(db,a,idSchema.parse(evResolve[1]),b));
  }
  const evDetail=path.match(/^\/evidence\/([a-f0-9-]{36})$/i);
  if(method==="GET" && evDetail) {
    return json(await transaction(db=>getEvidenceDetail(db,actorRequired(actor),idSchema.parse(evDetail[1]))));
  }
  if(method==="GET" && path==="/staff/sync/queue") {
    const state=url.searchParams.get("state")??undefined;
    const deviceId=url.searchParams.get("device_id")?idSchema.parse(url.searchParams.get("device_id")):undefined;
    return json(await transaction(db=>listEvidenceSyncQueue(db,actorRequired(actor),{state,device_id:deviceId})));
  }
  if(method==="POST" && path==="/staff/evidence/cleanup-expired") {
    return extraWrite(req,path,actor,z.object({min_age_minutes:z.number().int().min(1).max(10080).default(60)}),(db,a,b)=>cleanupExpiredUnfinishedUploads(db,b.min_age_minutes,a));
  }

  // ---------- TASK-188 Global Media & Evidence Center + Legacy Migration ----------
  if(method==="GET" && path==="/staff/admin/media") {
    const queryObj=Object.fromEntries([...url.searchParams].filter(([,v])=>v!==""));
    return json(await transaction(db=>listAdminMediaCenter(db,actorRequired(actor),queryObj)));
  }
  if(method==="GET" && path==="/staff/admin/media/stats") {
    return json(await transaction(db=>getAdminMediaStats(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/media/rate-cards") {
    return extraWrite(req,path,actor,createCostRateCardSchema,(db,a,b)=>createStorageCostRateCard(db,a,b),201);
  }
  const adminMediaDevHist=path.match(/^\/staff\/admin\/media\/devices\/([a-f0-9-]{36})\/history$/i);
  if(method==="GET" && adminMediaDevHist) {
    const queryObj=Object.fromEntries([...url.searchParams].filter(([,v])=>v!==""));
    return json(await transaction(db=>getDeviceMediaHistory(db,actorRequired(actor),idSchema.parse(adminMediaDevHist[1]),queryObj)));
  }
  const adminMediaEmpHist=path.match(/^\/staff\/admin\/media\/employees\/([a-f0-9-]{36})\/history$/i);
  if(method==="GET" && adminMediaEmpHist) {
    const queryObj=Object.fromEntries([...url.searchParams].filter(([,v])=>v!==""));
    return json(await transaction(db=>getEmployeeMediaHistory(db,actorRequired(actor),idSchema.parse(adminMediaEmpHist[1]),queryObj)));
  }
  if(method==="GET" && path==="/staff/admin/media/exports") {
    return json(await transaction(db=>listMediaExportJobs(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/media/exports") {
    return extraWrite(req,path,actor,createExportJobSchema,
      (db,a,b)=>createMediaExportJob(db,a,hash(getCookie(req,"session")),b),201);
  }
  const adminMediaExportDetail=path.match(/^\/staff\/admin\/media\/exports\/([a-f0-9-]{36})$/i);
  if(method==="GET" && adminMediaExportDetail) {
    return json(await transaction(db=>getMediaExportJob(db,actorRequired(actor),idSchema.parse(adminMediaExportDetail[1]))));
  }
  const adminMediaExportCancel=path.match(/^\/staff\/admin\/media\/exports\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && adminMediaExportCancel) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>cancelMediaExportJob(db,a,idSchema.parse(adminMediaExportCancel[1])));
  }
  if(method==="GET" && path==="/staff/admin/media/retention-requests") {
    return json(await transaction(db=>listMediaRetentionRequests(db,actorRequired(actor))));
  }
  const adminMediaRetReq=path.match(/^\/staff\/admin\/media\/([a-f0-9-]{36})\/retention-requests$/i);
  if(method==="POST" && adminMediaRetReq) {
    return extraWrite(req,path,actor,createRetentionRequestSchema,(db,a,b)=>createMediaRetentionRequest(db,a,idSchema.parse(adminMediaRetReq[1]),b),201);
  }
  const adminMediaRetDecide=path.match(/^\/staff\/admin\/media\/retention-requests\/([a-f0-9-]{36})\/decide$/i);
  if(method==="POST" && adminMediaRetDecide) {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=decideRetentionRequestSchema.parse(await input(req));
    const reqId=idSchema.parse(adminMediaRetDecide[1]);
    const res=await transaction(db=>idempotent(db,a.id+":"+path,key,data,()=>decideMediaRetentionRequest(db,a,hash(getCookie(req,"session")),reqId,data))) as {http_status?:number;error?:unknown};
    if(res.http_status) return json({error:res.error},res.http_status);
    return json(res,200);
  }
  const adminMediaMigSwitch=path.match(/^\/staff\/admin\/media\/migrations\/([a-f0-9-]{36})\/switch$/i);
  if(method==="POST" && adminMediaMigSwitch) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>switchVerifiedLegacyMigrationPointers(db,a,hash(getCookie(req,"session")),idSchema.parse(adminMediaMigSwitch[1])));
  }
  const adminMediaMigRollback=path.match(/^\/staff\/admin\/media\/migrations\/([a-f0-9-]{36})\/rollback-switch$/i);
  if(method==="POST" && adminMediaMigRollback) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>rollbackLegacyMigrationPointers(db,a,hash(getCookie(req,"session")),idSchema.parse(adminMediaMigRollback[1])));
  }
  if(method==="GET" && path==="/staff/admin/media/reconcile") {
    const status=url.searchParams.get("status")?.trim()||undefined;
    return json(await transaction(db=>listMediaReconciliationAnomalies(db,actorRequired(actor),status)));
  }
  if(method==="POST" && path==="/staff/admin/media/reconcile") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>runMediaReconciliation(db,a),201);
  }
  const adminMediaReconResolve=path.match(/^\/staff\/admin\/media\/reconcile\/anomalies\/([a-f0-9-]{36})\/resolve$/i);
  if(method==="POST" && adminMediaReconResolve) {
    return extraWrite(req,path,actor,z.object({note:z.string().trim().min(2).max(500)}),
      (db,a,b)=>resolveMediaReconciliationAnomaly(db,a,idSchema.parse(adminMediaReconResolve[1]),b.note));
  }
  if(method==="GET" && path==="/staff/admin/media/recovery/tombstones") {
    return json(await transaction(db=>listRevocationTombstones(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/media/recovery/replay-tombstones") {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>replayRevocationTombstones(db,a,hash(getCookie(req,"session"))));
  }
  const adminMediaStream=path.match(/^\/staff\/admin\/media\/([a-f0-9-]{36})\/stream$/i);
  if(method==="GET" && adminMediaStream) {
    const variant=z.enum(["original","normalized","thumbnail","annotated","video_playback","video_poster"]).default("original").parse(url.searchParams.get("variant")??"original");
    return await transaction(db=>streamAdminMediaObject(db,actorRequired(actor),idSchema.parse(adminMediaStream[1]),variant,req.headers.get("range")));
  }
  const adminMediaDetail=path.match(/^\/staff\/admin\/media\/([a-f0-9-]{36})$/i);
  if(method==="GET" && adminMediaDetail) {
    return json(await transaction(db=>getAdminMediaDetail(db,actorRequired(actor),idSchema.parse(adminMediaDetail[1]))));
  }

  // ---------- TASK-190 Full-Site i18n Platform ----------
  if(method==="GET" && path==="/public/locales") {
    return json(await listRegisteredLocales(pool));
  }
  if(method==="POST" && path==="/public/locale") {
    csrf(req,"origin_only");
    const body=publicLocaleSelectionSchema.parse(await input(req));
    const res=await transaction(db=>setPublicLocalePreference(db,actor,body));
    return json({locale:res.locale},200,[cookie("qcw_locale",res.locale,31536000)]);
  }
  if(method==="GET" && path==="/me/locale-preferences") {
    const a=actorRequired(actor);
    return json(await getLocalePreferencesForActor(pool,a,{
      cookieLocale:getCookie(req,"qcw_locale"),
      acceptLanguage:req.headers.get("accept-language"),
    }));
  }
  if(method==="PATCH" && path==="/me/locale-preferences") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=updateLocalePreferencesSchema.parse(await input(req));
    const res=await transaction(db=>idempotent(db,a.id+":"+path,key,data,()=>updateActorLocalePreferences(db,a,data))) as {ui_locale:string;cookie_header:string|null};
    const cookiesToSet=res.cookie_header?[cookie("qcw_locale",res.ui_locale,31536000)]:[];
    return json(res,200,cookiesToSet);
  }
  if(method==="GET" && path==="/staff/admin/i18n/overview") {
    return json(await transaction(db=>getAdminI18nOverview(db,actorRequired(actor))));
  }
  const i18nLocToggle=path.match(/^\/staff\/admin\/i18n\/locales\/([^/]+)\/status$/i);
  if(method==="POST" && i18nLocToggle) {
    let decodedCode:string;
    try {
      decodedCode=decodeURIComponent(i18nLocToggle[1]);
    } catch {
      throw new Problem("INVALID_REQUEST","Invalid locale code encoding.",422);
    }
    return extraWrite(req,path,actor,toggleLocaleStatusSchema,
      (db,a,b)=>toggleRegisteredLocale(db,a,hash(getCookie(req,"session")),decodedCode,b));
  }
  if(method==="GET" && path==="/staff/admin/i18n/translations") {
    return json(await transaction(db=>listDynamicTranslations(db,actorRequired(actor),{
      entity_type:url.searchParams.get("entity_type")??undefined,
      entity_id:url.searchParams.get("entity_id")?idSchema.parse(url.searchParams.get("entity_id")):undefined,
      locale:url.searchParams.get("locale")??undefined,
      status:url.searchParams.get("status")??undefined,
    })));
  }
  if(method==="POST" && path==="/staff/admin/i18n/translations") {
    return extraWrite(req,path,actor,upsertDynamicTranslationSchema,(db,a,b)=>upsertDynamicTranslation(db,a,b),201);
  }
  const i18nTransDecide=path.match(/^\/staff\/admin\/i18n\/translations\/([a-f0-9-]{36})\/decide$/i);
  if(method==="POST" && i18nTransDecide) {
    return extraWrite(req,path,actor,decideDynamicTranslationSchema,(db,a,b)=>decideDynamicTranslation(db,a,idSchema.parse(i18nTransDecide[1]),b));
  }
  if(method==="POST" && path==="/staff/admin/i18n/translations/mark-stale") {
    return extraWrite(req,path,actor,markTranslationsStaleSchema,(db,a,b)=>markEntityTranslationsStale(db,a,b));
  }
  if(method==="POST" && path==="/staff/admin/i18n/snapshots") {
    return extraWrite(req,path,actor,createLocaleSnapshotSchema,(db,a,b)=>createImmutableLocaleSnapshot(db,a,b),201);
  }

  // ---------- TASK-191 AI Providers, Models & Atomic Budget Ledger ----------
  if(method==="GET" && path==="/staff/admin/ai/overview") {
    return json(await transaction(db=>getAdminAiOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/ai/instances") {
    return extraWrite(req,path,actor,createAiInstanceSchema,(db,a,b)=>createAiProviderInstance(db,a,b),201);
  }
  const aiInstPatch=path.match(/^\/staff\/admin\/ai\/instances\/([a-f0-9-]{36})$/i);
  if(method==="PATCH" && aiInstPatch) {
    return extraWrite(req,path,actor,updateAiInstanceSchema,
      (db,a,b)=>updateAiProviderInstance(db,a,hash(getCookie(req,"session")),idSchema.parse(aiInstPatch[1]),b));
  }
  const aiInstSecret=path.match(/^\/staff\/admin\/ai\/instances\/([a-f0-9-]{36})\/secrets$/i);
  if(method==="POST" && aiInstSecret) {
    return extraWrite(req,path,actor,saveAiSecretSchema,
      (db,a,b)=>saveAiInstanceSecret(db,a,hash(getCookie(req,"session")),idSchema.parse(aiInstSecret[1]),b),201);
  }
  const aiInstSecretRevoke=path.match(/^\/staff\/admin\/ai\/instances\/([a-f0-9-]{36})\/secrets\/revoke$/i);
  if(method==="POST" && aiInstSecretRevoke) {
    return extraWrite(req,path,actor,revokeAiSecretSchema,
      (db,a,b)=>revokeAiInstanceSecret(db,a,hash(getCookie(req,"session")),idSchema.parse(aiInstSecretRevoke[1]),b));
  }
  const aiInstProbe=path.match(/^\/staff\/admin\/ai\/instances\/([a-f0-9-]{36})\/probe$/i);
  if(method==="POST" && aiInstProbe) {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),instId=idSchema.parse(aiInstProbe[1]);
    return json(await runIdempotentExternal(a.id+":"+path,key,{instance_id:instId},()=>probeAiProviderInstance(a,instId)));
  }
  const aiInstApprove=path.match(/^\/staff\/admin\/ai\/instances\/([a-f0-9-]{36})\/approve$/i);
  if(method==="POST" && aiInstApprove) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>approveAiProviderInstance(db,a,hash(getCookie(req,"session")),idSchema.parse(aiInstApprove[1])));
  }
  const aiInstDisable=path.match(/^\/staff\/admin\/ai\/instances\/([a-f0-9-]{36})\/(disable|archive)$/i);
  if(method==="POST" && aiInstDisable) {
    const targetState=aiInstDisable[2]==="archive"?"archived":"disabled";
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>transitionAiInstanceLifecycle(db,a,hash(getCookie(req,"session")),idSchema.parse(aiInstDisable[1]),targetState));
  }
  const aiModelsSync=path.match(/^\/staff\/admin\/ai\/instances\/([a-f0-9-]{36})\/models\/sync$/i);
  if(method==="POST" && aiModelsSync) {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),instId=idSchema.parse(aiModelsSync[1]);
    return json(await runIdempotentExternal(a.id+":"+path,key,{instance_id:instId},()=>syncAiProviderModels(a,instId)));
  }
  const aiModelManual=path.match(/^\/staff\/admin\/ai\/instances\/([a-f0-9-]{36})\/models$/i);
  if(method==="POST" && aiModelManual) {
    return extraWrite(req,path,actor,manualAiModelSchema,
      (db,a,b)=>registerAiModelManual(db,a,idSchema.parse(aiModelManual[1]),b),201);
  }
  const aiModelRates=path.match(/^\/staff\/admin\/ai\/models\/([a-f0-9-]{36})\/rates$/i);
  if(method==="POST" && aiModelRates) {
    return extraWrite(req,path,actor,appendAiRateSchema,
      (db,a,b)=>appendAiModelRateVersion(db,a,hash(getCookie(req,"session")),idSchema.parse(aiModelRates[1]),b),201);
  }
  const aiModelTest=path.match(/^\/staff\/admin\/ai\/models\/([a-f0-9-]{36})\/test$/i);
  if(method==="POST" && aiModelTest) {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),modelId=idSchema.parse(aiModelTest[1]);
    const body=syntheticTestSchema.parse(await input(req));
    return json(await runIdempotentExternal(a.id+":"+path,key,{model_id:modelId,...body},()=>runSyntheticTranslationTest(a,modelId,body)));
  }
  const aiModelApprove=path.match(/^\/staff\/admin\/ai\/models\/([a-f0-9-]{36})\/approve$/i);
  if(method==="POST" && aiModelApprove) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>approveAiModel(db,a,hash(getCookie(req,"session")),idSchema.parse(aiModelApprove[1])));
  }
  const aiModelDeprecate=path.match(/^\/staff\/admin\/ai\/models\/([a-f0-9-]{36})\/deprecate$/i);
  if(method==="POST" && aiModelDeprecate) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>deprecateAiModel(db,a,hash(getCookie(req,"session")),idSchema.parse(aiModelDeprecate[1])));
  }
  if(method==="POST" && path==="/staff/admin/ai/budget-policies") {
    return extraWrite(req,path,actor,upsertBudgetPolicySchema,
      (db,a,b)=>upsertAiBudgetPolicy(db,a,hash(getCookie(req,"session")),b));
  }
  if(method==="GET" && path==="/staff/admin/ai/invocations") {
    return json(await transaction(db=>listAiInvocations(db,actorRequired(actor),{
      instance_id:url.searchParams.get("instance_id")?idSchema.parse(url.searchParams.get("instance_id")):undefined,
      purpose_code:url.searchParams.get("purpose_code")??undefined,
      status:url.searchParams.get("status")??undefined,
    })));
  }
  if(method==="GET" && path==="/staff/admin/ai/costs") {
    return privateJson(await transaction(db=>getAdminAiCostLedger(db,actorRequired(actor),hash(getCookie(req,"session")))));
  }
  if(method==="POST" && (path==="/staff/admin/ai/costs/reconcile" ||
      path==="/staff/admin/ai/costs/evidence" || path==="/staff/admin/ai/costs/evidence/review")) {
    const action=path.endsWith("/review")?"review":path.endsWith("/evidence")?"submit":"reconcile";
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),body=await input(req);
    return privateJson(await transaction(db=>recordAiCostReconciliation(db,a,hash(getCookie(req,"session")),body,{path,key,action})),201);
  }

  // ---------- TASK-192 9-Purpose Routing, Prompts, Glossary, Jobs & Semantic Evals ----------
  if(method==="GET" && path==="/staff/admin/ai/prompts") {
    return json(await transaction(db=>listPromptVersions(db,actorRequired(actor),url.searchParams.get("purpose_code")??undefined)));
  }
  if(method==="POST" && path==="/staff/admin/ai/prompts/seed") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>seedDefaultAiPrompts(db,a),201);
  }
  if(method==="POST" && path==="/staff/admin/ai/prompts") {
    return extraWrite(req,path,actor,createPromptDraftSchema,(db,a,b)=>createPromptDraft(db,a,b),201);
  }
  const aiPromptPublish=path.match(/^\/staff\/admin\/ai\/prompts\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && aiPromptPublish) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>publishPromptVersion(db,a,hash(getCookie(req,"session")),idSchema.parse(aiPromptPublish[1])));
  }
  const aiPromptRollback=path.match(/^\/staff\/admin\/ai\/prompts\/([a-f0-9-]{36})\/rollback$/i);
  if(method==="POST" && aiPromptRollback) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>rollbackPromptVersion(db,a,hash(getCookie(req,"session")),idSchema.parse(aiPromptRollback[1])));
  }
  if(method==="GET" && path==="/staff/admin/ai/glossary") {
    return json(await transaction(db=>listGlossaryTerms(db,actorRequired(actor),url.searchParams.get("domain")??undefined)));
  }
  if(method==="POST" && path==="/staff/admin/ai/glossary") {
    return extraWrite(req,path,actor,createGlossaryTermSchema,(db,a,b)=>createGlossaryTerm(db,a,b),201);
  }
  const aiGlossaryApprove=path.match(/^\/staff\/admin\/ai\/glossary\/([a-f0-9-]{36})\/approve$/i);
  if(method==="POST" && aiGlossaryApprove) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>approveGlossaryTerm(db,a,idSchema.parse(aiGlossaryApprove[1])));
  }
  if(method==="GET" && path==="/staff/admin/ai/routes") {
    return json(await transaction(db=>listPurposeRoutes(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/ai/routes") {
    return extraWrite(req,path,actor,createPurposeRouteSchema,(db,a,b)=>createPurposeRouteDraft(db,a,b),201);
  }
  const aiRoutePublish=path.match(/^\/staff\/admin\/ai\/routes\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && aiRoutePublish) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>publishPurposeRoute(db,a,hash(getCookie(req,"session")),idSchema.parse(aiRoutePublish[1])));
  }
  const aiRouteRollback=path.match(/^\/staff\/admin\/ai\/routes\/([a-f0-9-]{36})\/rollback$/i);
  if(method==="POST" && aiRouteRollback) {
    return extraWrite(req,path,actor,z.object({}),
      (db,a)=>rollbackPurposeRoute(db,a,hash(getCookie(req,"session")),idSchema.parse(aiRouteRollback[1])));
  }
  if(method==="POST" && path==="/ai/translations/jobs") {
    return extraWrite(req,path,actor,enqueueTranslationJobSchema,(db,a,b)=>enqueueTranslationJob(db,a,b),201);
  }
  const aiJobGet=path.match(/^\/ai\/translations\/jobs\/([a-f0-9-]{36})$/i);
  if(method==="GET" && aiJobGet) {
    return json(await transaction(db=>getTranslationJobDetail(db,actorRequired(actor),idSchema.parse(aiJobGet[1]))));
  }
  const aiJobCancel=path.match(/^\/staff\/admin\/ai\/jobs\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && aiJobCancel) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>cancelTranslationJob(db,a,idSchema.parse(aiJobCancel[1])));
  }
  const aiJobRetry=path.match(/^\/staff\/admin\/ai\/jobs\/([a-f0-9-]{36})\/retry$/i);
  if(method==="POST" && aiJobRetry) {
    return extraWrite(req,path,actor,retryTranslationJobSchema,(db,a,b)=>retryTranslationJob(db,a,idSchema.parse(aiJobRetry[1]),b));
  }
  if(method==="POST" && path==="/staff/admin/ai/cache/invalidate") {
    return extraWrite(req,path,actor,z.object({tenant_scope_key:z.string().trim().min(3)}),
      (db,a,b)=>invalidateTenantTranslationCache(db,a,b.tenant_scope_key));
  }
  if(method==="GET" && path==="/staff/admin/ai/evals") {
    return json(await transaction(db=>listEvalRuns(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/ai/evals/seed") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>seedDefaultEvalCases(db,a),201);
  }
  if(method==="POST" && path==="/staff/admin/ai/evals/run") {
    return extraWrite(req,path,actor,runEvalSuiteSchema,(db,a,b)=>runTranslationEvalSuite(db,a,b),201);
  }
  const aiEvalReview=path.match(/^\/staff\/admin\/ai\/evals\/([a-f0-9-]{36})\/review$/i);
  if(method==="POST" && aiEvalReview) {
    return extraWrite(req,path,actor,reviewEvalHumanQaSchema,(db,a,b)=>reviewEvalRunHumanQa(db,a,idSchema.parse(aiEvalReview[1]),b));
  }

  // ---------- TASK-193 Dynamic Translation Component Workflow & Review/Batch Center (PAGE-M43) ----------
  if(method==="POST" && path==="/staff/admin/translations/request") {
    return extraWrite(req,path,actor,requestTranslationSchema,(db,a,b)=>requestFieldOrFormTranslation(db,a,b));
  }
  const dynTransDiff=path.match(/^\/staff\/admin\/translations\/([a-f0-9-]{36})\/diff$/i);
  if(method==="GET" && dynTransDiff) {
    return json(await transaction(db=>getTranslationDiff(db,actorRequired(actor),idSchema.parse(dynTransDiff[1]))));
  }
  const dynTransApply=path.match(/^\/staff\/admin\/translations\/([a-f0-9-]{36})\/apply-candidate$/i);
  if(method==="POST" && dynTransApply) {
    return extraWrite(req,path,actor,applyCandidateSchema,(db,a,b)=>applyTranslationCandidate(db,a,idSchema.parse(dynTransApply[1]),b));
  }
  const dynTransReject=path.match(/^\/staff\/admin\/translations\/([a-f0-9-]{36})\/reject-candidate$/i);
  if(method==="POST" && dynTransReject) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>rejectTranslationCandidate(db,a,idSchema.parse(dynTransReject[1])));
  }
  if(method==="POST" && path==="/staff/admin/translations/publish-check") {
    return extraWrite(req,path,actor,publishCheckSchema,
      (db,a,b)=>assertRequiredLocalesReadyForPublish(db,a,b.entity_type,b.entity_id,b.required_fields,b.required_locales));
  }
  if(method==="POST" && path==="/staff/admin/translations/publish-entity") {
    return extraWrite(req,path,actor,publishEntityTranslationsSchema,(db,a,b)=>publishEntityTranslations(db,a,b));
  }
  if(method==="POST" && path==="/staff/admin/translations/batches/preview") {
    return extraWrite(req,path,actor,previewBatchSchema,(db,a,b)=>previewTranslationBatch(db,a,b));
  }
  if(method==="GET" && path==="/staff/admin/translations/batches") {
    return json(await transaction(db=>listTranslationBatches(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/translations/batches") {
    return extraWrite(req,path,actor,createBatchSchema,(db,a,b)=>createTranslationBatch(db,a,b),201);
  }
  const dynBatchDetail=path.match(/^\/staff\/admin\/translations\/batches\/([a-f0-9-]{36})$/i);
  if(method==="GET" && dynBatchDetail) {
    return json(await transaction(db=>getTranslationBatchDetail(db,actorRequired(actor),idSchema.parse(dynBatchDetail[1]))));
  }
  const dynBatchPause=path.match(/^\/staff\/admin\/translations\/batches\/([a-f0-9-]{36})\/pause$/i);
  if(method==="POST" && dynBatchPause) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>pauseTranslationBatch(db,a,idSchema.parse(dynBatchPause[1])));
  }
  const dynBatchResume=path.match(/^\/staff\/admin\/translations\/batches\/([a-f0-9-]{36})\/resume$/i);
  if(method==="POST" && dynBatchResume) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>resumeTranslationBatch(db,a,idSchema.parse(dynBatchResume[1])));
  }
  const dynBatchCancel=path.match(/^\/staff\/admin\/translations\/batches\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && dynBatchCancel) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>cancelTranslationBatch(db,a,idSchema.parse(dynBatchCancel[1])));
  }
  const dynBatchRetry=path.match(/^\/staff\/admin\/translations\/batches\/([a-f0-9-]{36})\/retry-failed$/i);
  if(method==="POST" && dynBatchRetry) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>retryFailedBatchItems(db,a,idSchema.parse(dynBatchRetry[1])));
  }
  const dynBatchExport=path.match(/^\/staff\/admin\/translations\/batches\/([a-f0-9-]{36})\/export$/i);
  if(method==="GET" && dynBatchExport) {
    const out=await transaction(db=>exportTranslationBatchCsv(db,actorRequired(actor),hash(getCookie(req,"session")),idSchema.parse(dynBatchExport[1])));
    return new Response(out.csv,{status:200,headers:{"content-type":"text/csv; charset=utf-8","content-disposition":`attachment; filename="${out.filename}"`}});
  }

  const staffSessionHash=hash(getCookie(req,"session"));
  if(method==="GET" && path==="/staff/admin/knowledge/overview") {
    return json(await transaction(db=>listKnowledgeOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/knowledge/seed-init") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>initializeKnowledgeBase(db,a,staffSessionHash));
  }
  if(method==="POST" && path==="/staff/admin/knowledge/compile-preview") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),async(db,a,b)=>{
      role(a,"super_admin","template_admin","reviewer","warehouse_admin","inspector","support");
      const canOverrideCaps=a.roles.some(r=>r==="super_admin"||r==="template_admin"||r==="reviewer");
      const payload=canOverrideCaps?b:{...b,available_capabilities:undefined};
      return compileKnowledgeTaskBlueprint(db,payload);
    });
  }
  if(method==="GET" && path==="/staff/admin/knowledge/export") {
    const kindParam=url.searchParams.get("kind");
    return json(await transaction(db=>exportKnowledgeSnapshot(db,actorRequired(actor),staffSessionHash,kindParam?parseKnowledgeKind(kindParam):undefined)));
  }
  const kbListOrSave=path.match(/^\/staff\/admin\/knowledge\/entities\/([a-z_]+)$/i);
  if(method==="GET" && kbListOrSave) {
    const k=parseKnowledgeKind(kbListOrSave[1]);
    return json(await transaction(db=>listKnowledgeEntities(db,actorRequired(actor),k,{
      status:url.searchParams.get("status")??undefined,
      group_code:url.searchParams.get("group_code")??undefined,
      module_code:url.searchParams.get("module_code")??undefined,
      locale:url.searchParams.get("locale")??undefined,
      search:url.searchParams.get("search")??undefined,
    })));
  }
  if(method==="POST" && kbListOrSave) {
    const k=parseKnowledgeKind(kbListOrSave[1]);
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>saveKnowledgeEntity(db,a,k,b,staffSessionHash));
  }
  const kbClone=path.match(/^\/staff\/admin\/knowledge\/product-types\/([a-f0-9-]{36})\/clone$/i);
  if(method==="POST" && kbClone) {
    return extraWrite(req,path,actor,z.object({code:z.string(),name_zh:z.string(),name_en:z.string(),note:z.string().optional()}),
      (db,a,b)=>cloneProductType(db,a,idSchema.parse(kbClone[1]),b,staffSessionHash),201);
  }
  const kbBatch=path.match(/^\/staff\/admin\/knowledge\/entities\/([a-z_]+)\/(batch-submit|batch-publish)$/i);
  if(method==="POST" && kbBatch) {
    const k=parseKnowledgeKind(kbBatch[1]);
    const act=kbBatch[2]==="batch-submit"?"submit":"publish";
    return extraWrite(req,path,actor,z.object({ids:z.array(idSchema).min(1).max(200),public_sellable:z.boolean().optional(),note:z.string().optional()}),
      (db,a,b)=>batchKnowledgeTransition(db,a,act,k,b.ids,{public_sellable:b.public_sellable,note:b.note},staffSessionHash));
  }
  const kbAction=path.match(/^\/staff\/admin\/knowledge\/entities\/([a-z_]+)\/([a-f0-9-]{36})\/(submit|publish|retire|rollback)$/i);
  if(method==="POST" && kbAction) {
    const k=parseKnowledgeKind(kbAction[1]);
    const id=idSchema.parse(kbAction[2]);
    const act=kbAction[3];
    if(act==="submit") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>submitKnowledgeEntity(db,a,k,id,b.note,staffSessionHash));
    }
    if(act==="publish") {
      return extraWrite(req,path,actor,z.object({public_sellable:z.boolean().optional(),note:z.string().optional()}),
        (db,a,b)=>publishKnowledgeEntity(db,a,k,id,b,staffSessionHash));
    }
    if(act==="retire") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>retireKnowledgeEntity(db,a,k,id,b.note,staffSessionHash));
    }
    return extraWrite(req,path,actor,z.object({target_version:z.number().int().min(1),note:z.string().optional()}),
      (db,a,b)=>rollbackKnowledgeEntity(db,a,k,id,b.target_version,b.note,staffSessionHash));
  }
  const kbHistory=path.match(/^\/staff\/admin\/knowledge\/entities\/([a-z_]+)\/([a-f0-9-]{36})\/history$/i);
  if(method==="GET" && kbHistory) {
    const k=parseKnowledgeKind(kbHistory[1]);
    const id=idSchema.parse(kbHistory[2]);
    return json({history:await transaction(db=>getKnowledgeRevisionHistory(db,actorRequired(actor),k,id))});
  }

  if(method==="GET" && path==="/staff/admin/measurement-templates/overview") {
    return json(await transaction(db=>getMeasurementOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/measurement-templates/seed-init") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>initializeMeasurementTemplates(db,a,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/measurement-templates/presets") {
    const current=actorRequired(actor);
    role(current,...MEASUREMENT_READ_ROLES);
    return json({
      presets:await transaction(db=>db.query("select * from measurement_camera_presets order by sort_order asc, code asc").then(r=>r.rows)),
    });
  }
  if(method==="POST" && path==="/staff/admin/measurement-templates/presets") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>saveCameraPreset(db,a,b,staffSessionHash));
  }
  if(method==="POST" && path==="/staff/admin/measurement-templates/batch-publish") {
    return extraWrite(req,path,actor,z.object({ids:z.array(idSchema).min(1).max(100),note:z.string().optional()}),
      (db,a,b)=>batchPublishMeasurementTemplates(db,a,b.ids,b.note,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/measurement-templates") {
    return json(await transaction(db=>listMeasurementTemplates(db,actorRequired(actor),{
      status:url.searchParams.get("status")??undefined,
      product_type_code:url.searchParams.get("product_type_code")??undefined,
      search:url.searchParams.get("search")??undefined,
    })));
  }
  if(method==="POST" && path==="/staff/admin/measurement-templates") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>saveMeasurementTemplateDraft(db,a,b,staffSessionHash));
  }
  const mtDetail=path.match(/^\/staff\/admin\/measurement-templates\/([a-f0-9-]{36})$/i);
  if(method==="GET" && mtDetail) {
    return json(await transaction(db=>getMeasurementTemplateDetail(db,actorRequired(actor),idSchema.parse(mtDetail[1]))));
  }
  const mtVersions=path.match(/^\/staff\/admin\/measurement-templates\/([a-f0-9-]{36})\/versions$/i);
  if(method==="GET" && mtVersions) {
    return json({versions:await transaction(db=>listMeasurementTemplateVersions(db,actorRequired(actor),idSchema.parse(mtVersions[1])))});
  }
  const mtClone=path.match(/^\/staff\/admin\/measurement-templates\/([a-f0-9-]{36})\/clone$/i);
  if(method==="POST" && mtClone) {
    return extraWrite(req,path,actor,z.object({
      code:z.string(),
      name_zh:z.string(),
      name_en:z.string(),
      inherit:z.boolean().optional(),
      applicable_product_type_codes:z.array(z.string()).optional(),
    }),(db,a,b)=>cloneMeasurementTemplate(db,a,idSchema.parse(mtClone[1]),b,staffSessionHash),201);
  }
  const mtAction=path.match(/^\/staff\/admin\/measurement-templates\/([a-f0-9-]{36})\/(submit|publish|retire|rollback)$/i);
  if(method==="POST" && mtAction) {
    const id=idSchema.parse(mtAction[1]);
    const act=mtAction[2];
    if(act==="submit") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>submitMeasurementTemplate(db,a,id,b.note,staffSessionHash));
    }
    if(act==="publish") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>publishMeasurementTemplate(db,a,id,b.note,staffSessionHash));
    }
    if(act==="retire") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>retireMeasurementTemplate(db,a,id,b.note,staffSessionHash));
    }
    return extraWrite(req,path,actor,z.object({target_version:z.number().int().min(1),note:z.string().optional()}),
      (db,a,b)=>rollbackMeasurementTemplate(db,a,id,b.target_version,b.note,staffSessionHash));
  }

  // Unified Modular Pricing Public/Customer Endpoints (§06-§08, §43.2, T01, T30)
  if(method==="POST" && path==="/pricing/quote") {
    csrf(req,actor?"session":"origin_only");
    const parsed=quoteRequestSchema.parse(await input(req));
    if(!actor) {
      guard(parsed.quote_kind==="simulation","UNAUTHORIZED","Anonymous visitors may only run 'simulation' quotes; sign in for formal quotes.",401);
      return json(await transaction(db=>createUnifiedQuote(db,null,parsed)));
    }
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    return json(await transaction(db=>idempotent(db,actor.id+":"+path,key,parsed,()=>createUnifiedQuote(db,actor,parsed))),parsed.quote_kind==="simulation"?200:201);
  }
  const pricingQuoteId=path.match(/^\/pricing\/quotes\/([a-f0-9-]{36})$/i);
  if(method==="GET" && pricingQuoteId) {
    return json(await transaction(db=>getUnifiedQuoteDetail(db,actorRequired(actor),idSchema.parse(pricingQuoteId[1]))));
  }
  const pricingQuoteLock=path.match(/^\/pricing\/quotes\/([a-f0-9-]{36})\/verify-lock$/i);
  if(method==="POST" && pricingQuoteLock) {
    csrf(req);
    const a=actorRequired(actor);
    idSchema.parse(req.headers.get("idempotency-key"));
    const id=idSchema.parse(pricingQuoteLock[1]);
    const out=await transaction(db=>verifyAndLockUnifiedQuote(db,a,id));
    if(!out.ok) return json({error:{code:out.errorCode,message:out.message}},out.status);
    return json(out.quote);
  }

  // Staff Admin Unified Pricing Console (PAGE-M22)
  if(method==="GET" && path==="/staff/admin/pricing/overview") {
    return json(await transaction(db=>getPricingOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/pricing/seed-init") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>initializeUnifiedPricing(db,a,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/pricing/books") {
    return json(await transaction(db=>listPricingBooks(db,actorRequired(actor),{
      status:url.searchParams.get("status")??undefined,
      search:url.searchParams.get("search")??undefined,
    })));
  }
  if(method==="POST" && path==="/staff/admin/pricing/books") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>savePricingBookDraft(db,a,b,staffSessionHash));
  }
  const pbDetail=path.match(/^\/staff\/admin\/pricing\/books\/([a-f0-9-]{36})$/i);
  if(method==="GET" && pbDetail) {
    return json(await transaction(db=>getPricingBookDetail(db,actorRequired(actor),idSchema.parse(pbDetail[1]))));
  }
  const pbVersions=path.match(/^\/staff\/admin\/pricing\/books\/([a-f0-9-]{36})\/versions$/i);
  if(method==="GET" && pbVersions) {
    return json({versions:await transaction(db=>listPricingBookVersions(db,actorRequired(actor),idSchema.parse(pbVersions[1])))});
  }
  const pbExport=path.match(/^\/staff\/admin\/pricing\/books\/([a-f0-9-]{36})\/export$/i);
  if(method==="GET" && pbExport) {
    return json(await transaction(db=>exportPricingBookSnapshot(db,actorRequired(actor),idSchema.parse(pbExport[1]),staffSessionHash)));
  }
  const pbClone=path.match(/^\/staff\/admin\/pricing\/books\/([a-f0-9-]{36})\/clone$/i);
  if(method==="POST" && pbClone) {
    return extraWrite(req,path,actor,z.object({
      code:z.string(),
      name_zh:z.string(),
      name_en:z.string(),
      note:z.string().optional(),
    }),(db,a,b)=>clonePricingBook(db,a,idSchema.parse(pbClone[1]),b,staffSessionHash),201);
  }
  const pbAdjust=path.match(/^\/staff\/admin\/pricing\/books\/([a-f0-9-]{36})\/batch-adjust$/i);
  if(method==="POST" && pbAdjust) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>batchAdjustPricingBook(db,a,idSchema.parse(pbAdjust[1]),b,staffSessionHash));
  }
  const pbSim=path.match(/^\/staff\/admin\/pricing\/books\/([a-f0-9-]{36})\/simulate$/i);
  if(method==="POST" && pbSim) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),async(db,a,b)=>{
      const bookId=idSchema.parse(pbSim[1]);
      if(b.run_worked_examples===true) {
        const detail=await getPricingBookDetail(db,a,bookId);
        return { worked_examples: runSection43WorkedExamples(detail.book) };
      }
      return createUnifiedQuote(db,a,{...b,quote_kind:"simulation",draft_book_id:bookId});
    });
  }
  const pbAction=path.match(/^\/staff\/admin\/pricing\/books\/([a-f0-9-]{36})\/(submit|publish|retire|rollback)$/i);
  if(method==="POST" && pbAction) {
    const id=idSchema.parse(pbAction[1]);
    const act=pbAction[2];
    if(act==="submit") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>submitPricingBook(db,a,id,b.note,staffSessionHash));
    }
    if(act==="publish") {
      return commercialPublicationWrite(req,path,actor,{bookId:id},
        z.object({note:z.string().optional(),publication_scope:z.enum(["sandbox_acceptance","production_pending_197b","production"]).optional()}),
        (db,a,b)=>publishPricingBook(db,a,id,b.note,staffSessionHash,b.publication_scope));
    }
    if(act==="retire") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>retirePricingBook(db,a,id,b.note,staffSessionHash));
    }
    return extraWrite(req,path,actor,z.object({target_version:z.number().int().min(1),note:z.string().optional()}),
      (db,a,b)=>rollbackPricingBook(db,a,id,b.target_version,b.note,staffSessionHash));
  }
  const pbRevoke=path.match(/^\/staff\/admin\/pricing\/books\/([a-f0-9-]{36})\/versions\/([0-9]+)\/revoke$/i);
  if(method==="POST" && pbRevoke) {
    const id=idSchema.parse(pbRevoke[1]);
    const ver=z.coerce.number().int().min(1).parse(pbRevoke[2]);
    return extraWrite(req,path,actor,z.object({note:z.string().optional()}),
      (db,a,b)=>revokeScheduledPricingBookVersion(db,a,id,ver,b.note,staffSessionHash));
  }

  // Real-Clock Labor Capture, Statistical Percentiles, Cost Models & Margin Sandbox (TASK-198 / §10 / §43.3 / PAGE-M22)
  if(method==="POST" && path==="/staff/labor/events/start") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>startLaborEvent(db,a,b),201);
  }
  const laborPause=path.match(/^\/staff\/labor\/events\/([a-f0-9-]{36})\/pause$/i);
  if(method==="POST" && laborPause) {
    return extraWrite(req,path,actor,z.object({wait_reason:z.string().optional()}),
      (db,a,b)=>pauseLaborEvent(db,a,idSchema.parse(laborPause[1]),b.wait_reason));
  }
  const laborResume=path.match(/^\/staff\/labor\/events\/([a-f0-9-]{36})\/resume$/i);
  if(method==="POST" && laborResume) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>resumeLaborEvent(db,a,idSchema.parse(laborResume[1])));
  }
  const laborComplete=path.match(/^\/staff\/labor\/events\/([a-f0-9-]{36})\/complete$/i);
  if(method==="POST" && laborComplete) {
    return extraWrite(req,path,actor,z.object({
      ended_at:z.iso.datetime({offset:true}).optional(),
      is_rework:z.boolean().optional(),
      rework_attribution:z.string().optional(),
    }),(db,a,b)=>completeLaborEvent(db,a,idSchema.parse(laborComplete[1]),{
      endedAt:b.ended_at,isRework:b.is_rework,reworkAttribution:b.rework_attribution,
    }));
  }
  if(method==="POST" && path==="/staff/labor/events/background-metric") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>recordBackgroundSystemMetric(db,a,b),201);
  }
  if(method==="POST" && path==="/staff/labor/events/mark-stale-calibration") {
    return extraWrite(req,path,actor,z.object({max_age_minutes:z.number().int().min(1).max(10080).default(240)}),
      (db,a,b)=>markStaleOpenLaborEventsPendingCalibration(db,a,b.max_age_minutes,staffSessionHash));
  }
  const laborCorrect=path.match(/^\/staff\/labor\/events\/([a-f0-9-]{36})\/correct$/i);
  if(method==="POST" && laborCorrect) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),
      (db,a,b)=>correctLaborEvent(db,a,idSchema.parse(laborCorrect[1]),b,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/labor/events") {
    return json(await transaction(db=>listLaborEvents(db,actorRequired(actor),{
      order_id:url.searchParams.get("order_id")??undefined,
      inspection_task_id:url.searchParams.get("inspection_task_id")??undefined,
      operator_id:url.searchParams.get("operator_id")??undefined,
      status:url.searchParams.get("status")??undefined,
      limit:url.searchParams.get("limit")??undefined,
    })));
  }
  if(method==="GET" && path==="/staff/labor/stats") {
    return json(await transaction(db=>getLaborStatistics(db,actorRequired(actor),{
      product_type_code:url.searchParams.get("product_type_code")??undefined,
      complexity_code:url.searchParams.get("complexity_code")??undefined,
      module_code:url.searchParams.get("module_code")??undefined,
      days:url.searchParams.get("days")??undefined,
    })));
  }
  if(method==="GET" && path==="/staff/admin/cost-models/overview") {
    return json(await transaction(db=>getLaborCostOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/cost-models/seed-init") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>initializeLaborAndCostDefaults(db,a,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/cost-models/baselines") {
    return json(await transaction(db=>listLaborBaselines(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/cost-models/baselines") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),
      (db,a,b)=>updateLaborBaselineAssumption(db,a,b,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/cost-models") {
    return json(await transaction(db=>listCostModels(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/cost-models") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),
      (db,a,b)=>saveCostModelDraft(db,a,b,staffSessionHash));
  }
  const cmDetail=path.match(/^\/staff\/admin\/cost-models\/([a-f0-9-]{36})$/i);
  if(method==="GET" && cmDetail) {
    return json(await transaction(db=>getCostModelDetail(db,actorRequired(actor),idSchema.parse(cmDetail[1]))));
  }
  const cmAction=path.match(/^\/staff\/admin\/cost-models\/([a-f0-9-]{36})\/(submit|publish|retire|rollback)$/i);
  if(method==="POST" && cmAction) {
    const id=idSchema.parse(cmAction[1]);
    const act=cmAction[2];
    if(act==="submit") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>submitCostModel(db,a,id,b.note,staffSessionHash));
    }
    if(act==="publish") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>publishCostModel(db,a,id,b.note,staffSessionHash));
    }
    if(act==="retire") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}),(db,a,b)=>retireCostModel(db,a,id,b.note,staffSessionHash));
    }
    return extraWrite(req,path,actor,z.object({target_version:z.number().int().min(1),note:z.string().optional()}),
      (db,a,b)=>rollbackCostModel(db,a,id,b.target_version,b.note,staffSessionHash));
  }
  if(method==="POST" && path==="/staff/admin/cost-models/simulate-margin") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),
      (db,a,b)=>simulateUnitEconomicsAndMargin(db,a,b));
  }
  if(method==="POST" && path==="/staff/admin/cost-models/standard-matrix") {
    return extraWrite(req,path,actor,z.object({
      cost_model_id:z.string().uuid().optional(),
      pricing_book_id:z.string().uuid().optional(),
    }),(db,a,b)=>generateStandardCostMatrix(db,a,b));
  }
  const orderCostEntries=path.match(/^\/staff\/admin\/orders\/([a-f0-9-]{36})\/cost-entries$/i);
  if(method==="POST" && orderCostEntries) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),
      (db,a,b)=>recordOrderCostEntry(db,a,idSchema.parse(orderCostEntries[1]),b,staffSessionHash),201);
  }
  const orderCostBreakdown=path.match(/^\/staff\/admin\/orders\/([a-f0-9-]{36})\/cost-breakdown$/i);
  if(method==="GET" && orderCostBreakdown) {
    return json(await transaction(db=>getOrderCostProfitBreakdown(db,actorRequired(actor),idSchema.parse(orderCostBreakdown[1]))));
  }

  // TASK-199: Capacity & Dynamic SLA routes
  if(method==="POST" && path==="/staff/admin/capacity/seed") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>initializeCapacitySlaDefaults(db,a,staffSessionHash),201);
  }
  if(method==="GET" && path==="/staff/admin/capacity/dashboard") {
    const query=Object.fromEntries(new URL(req.url).searchParams.entries());
    return json(await transaction(db=>getWarehouseCapacityDashboard(db,actorRequired(actor),query)));
  }
  if(method==="GET" && path==="/staff/admin/capacity/policies") {
    return json(await transaction(db=>listCapacitySlaPolicies(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/capacity/policies") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),
      (db,a,b)=>saveCapacityPolicyDraft(db,a,b,staffSessionHash));
  }
  const capPolicyDetail=path.match(/^\/staff\/admin\/capacity\/policies\/([a-f0-9-]{36})$/i);
  if(method==="GET" && capPolicyDetail) {
    return json(await transaction(db=>getCapacityPolicyDetail(db,actorRequired(actor),idSchema.parse(capPolicyDetail[1]))));
  }
  const capPolicyAction=path.match(/^\/staff\/admin\/capacity\/policies\/([a-f0-9-]{36})\/(submit|publish|retire|rollback)$/i);
  if(method==="POST" && capPolicyAction) {
    const id=idSchema.parse(capPolicyAction[1]);
    const act=capPolicyAction[2];
    if(act==="submit") {
      return extraWrite(req,path,actor,z.object({note:z.string().optional()}).default({}),(db,a,b)=>submitCapacityPolicy(db,a,id,b.note,staffSessionHash));
    }
    if(act==="publish") {
      return commercialPublicationWrite(req,path,actor,{policyId:id},
        z.object({publication_scope:z.enum(["sandbox_acceptance","production"]).optional(),note:z.string().optional()}).default({}),
        (db,a,b)=>publishCapacityPolicy(db,a,id,b,staffSessionHash));
    }
    if(act==="retire") {
      return extraWrite(req,path,actor,z.object({reason:z.string().min(3)}),(db,a,b)=>retireCapacityPolicy(db,a,id,b.reason,staffSessionHash));
    }
    return extraWrite(req,path,actor,z.object({target_version:z.number().int().min(1)}),
      (db,a,b)=>rollbackCapacityPolicy(db,a,id,b.target_version,staffSessionHash));
  }
  if(method==="POST" && path==="/staff/admin/capacity/simulate") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),
      (db,a,b)=>calculateWorkloadAndSla(db,a,b,staffSessionHash));
  }
  const orderSlaRead=path.match(/^\/staff\/admin\/orders\/([a-f0-9-]{36})\/sla$/i);
  if(method==="GET" && orderSlaRead) {
    return json(await transaction(db=>getOrderSlaCommitments(db,actorRequired(actor),idSchema.parse(orderSlaRead[1]))));
  }
  const orderSlaStart=path.match(/^\/staff\/admin\/orders\/([a-f0-9-]{36})\/sla\/start$/i);
  if(method==="POST" && orderSlaStart) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),
      (db,a,b)=>startOrderSlaCommitment(db,a,idSchema.parse(orderSlaStart[1]),b,staffSessionHash),201);
  }
  const slaClockAction=path.match(/^\/staff\/admin\/sla\/([a-f0-9-]{36})\/(pause|resume|extend)$/i);
  if(method==="POST" && slaClockAction) {
    const id=idSchema.parse(slaClockAction[1]);
    const act=slaClockAction[2];
    if(act==="pause") {
      return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>pauseOrderSlaCommitment(db,a,id,b,staffSessionHash));
    }
    if(act==="resume") {
      return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>resumeOrderSlaCommitment(db,a,id,b,staffSessionHash));
    }
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>extendOrderSlaCommitment(db,a,id,b,staffSessionHash));
  }

  // TASK-200: Public Website Contact Config & Retired Route (301/410) Admin Governance
  if(method==="GET" && path==="/staff/admin/public-contact-config") {
    return json(await transaction(db=>getAdminPublicContactConfig(db,actorRequired(actor))));
  }
  if(method==="PUT" && path==="/staff/admin/public-contact-config") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>updatePublicContactConfig(db,a,b,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/public-retired-routes") {
    return json(await transaction(db=>listPublicRetiredRoutes(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/public-retired-routes") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>upsertPublicRetiredRoute(db,a,b,staffSessionHash));
  }
  if(method==="DELETE" && path==="/staff/admin/public-retired-routes") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>deletePublicRetiredRoute(db,a,b,staffSessionHash));
  }

  // TASK-203: Website CMS, Bilingual Translation, Non-Author Publish/Rollback, Public Media, SEO & Privacy-Safe Funnel
  if(method==="GET" && path==="/staff/admin/website/overview") {
    return json(await transaction(db=>getAdminWebsiteOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/website/seed-init") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>seedWebsiteCms(db,a),201);
  }
  if(method==="GET" && path==="/staff/admin/website/pages") {
    return json(await transaction(db=>listCmsPages(db,actorRequired(actor),{
      status:url.searchParams.get("status")??undefined,
      search:url.searchParams.get("search")??undefined,
    })));
  }
  const cmsPageDetail=path.match(/^\/staff\/admin\/website\/pages\/([a-f0-9-]{36})$/i);
  if(method==="GET" && cmsPageDetail) {
    return json(await transaction(db=>getCmsPageDetail(db,actorRequired(actor),idSchema.parse(cmsPageDetail[1]))));
  }
  const cmsPageDraft=path.match(/^\/staff\/admin\/website\/pages\/([a-f0-9-]{36})\/draft$/i);
  if(method==="PUT" && cmsPageDraft) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>saveCmsPageDraft(db,a,idSchema.parse(cmsPageDraft[1]),b));
  }
  const cmsPageTranslate=path.match(/^\/staff\/admin\/website\/pages\/([a-f0-9-]{36})\/translate$/i);
  if(method==="POST" && cmsPageTranslate) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>requestCmsPageTranslation(db,a,idSchema.parse(cmsPageTranslate[1]),b));
  }
  const cmsPreviewToken=path.match(/^\/staff\/admin\/website\/pages\/([a-f0-9-]{36})\/preview-token$/i);
  if(method==="POST" && cmsPreviewToken) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()).default({}),(db,a,b)=>createCmsPreviewToken(db,a,idSchema.parse(cmsPreviewToken[1]),b),201);
  }
  const cmsPreviewRead=path.match(/^\/staff\/admin\/website\/preview\/([A-Za-z0-9_-]{16,128})$/);
  if(method==="GET" && cmsPreviewRead) {
    const loc=url.searchParams.get("locale")==="zh-CN"?"zh-CN":"en-US";
    return privateJson(await transaction(db=>getCmsPreviewByToken(db,actorRequired(actor),cmsPreviewRead[1],loc)));
  }
  const cmsPageDiff=path.match(/^\/staff\/admin\/website\/pages\/([a-f0-9-]{36})\/diff$/i);
  if(method==="GET" && cmsPageDiff) {
    const fromV=z.coerce.number().int().min(1).parse(url.searchParams.get("from"));
    const toV=z.coerce.number().int().min(1).parse(url.searchParams.get("to"));
    return json(await transaction(db=>diffCmsPageVersions(db,actorRequired(actor),idSchema.parse(cmsPageDiff[1]),fromV,toV)));
  }
  const cmsPageAction=path.match(/^\/staff\/admin\/website\/pages\/([a-f0-9-]{36})\/(submit|publish|rollback|archive)$/i);
  if(method==="POST" && cmsPageAction) {
    const pageId=idSchema.parse(cmsPageAction[1]);
    const act=cmsPageAction[2];
    if(act==="submit") {
      return extraWrite(req,path,actor,z.record(z.string(),z.unknown()).default({}),(db,a,b)=>submitCmsPageForReview(db,a,pageId,b));
    }
    if(act==="publish") {
      return extraWrite(req,path,actor,z.record(z.string(),z.unknown()).default({}),(db,a,b)=>publishCmsPage(db,a,pageId,b,staffSessionHash));
    }
    if(act==="rollback") {
      return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>rollbackCmsPageVersion(db,a,pageId,b,staffSessionHash));
    }
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>archiveCmsPage(db,a,pageId,b,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/website/media") {
    return json(await transaction(db=>listPublicMediaAssets(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/website/media") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>createPublicMediaAsset(db,a,b),201);
  }
  const cmsMediaUpdate=path.match(/^\/staff\/admin\/website\/media\/([a-f0-9-]{36})$/i);
  if(method==="PUT" && cmsMediaUpdate) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>updatePublicMediaAsset(db,a,idSchema.parse(cmsMediaUpdate[1]),b));
  }
  const cmsMediaRevoke=path.match(/^\/staff\/admin\/website\/media\/([a-f0-9-]{36})\/revoke$/i);
  if(method==="POST" && cmsMediaRevoke) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>revokePublicMediaAsset(db,a,idSchema.parse(cmsMediaRevoke[1]),b,staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/website/funnel") {
    const days=Number(url.searchParams.get("days")??30);
    return json(await transaction(db=>getAdminWebsiteFunnelSummary(db,actorRequired(actor),days)));
  }
  if(method==="GET" && path==="/staff/admin/website/seo-audit") {
    return json(await transaction(db=>getAdminWebsiteSeoAudit(db,actorRequired(actor))));
  }

  // TASK-202: Admin Inquiries & Structured Manual Quotes (PAGE-M49)
  if(method==="GET" && path==="/staff/admin/inquiries") {
    return json(await transaction(db=>listAdminInquiries(db,actorRequired(actor),{
      status:url.searchParams.get("status")??undefined,
      verification_status:url.searchParams.get("verification_status")??undefined,
      inquiry_type:url.searchParams.get("inquiry_type")??undefined,
      assignee:url.searchParams.get("assignee")??undefined,
      q:url.searchParams.get("q")??undefined,
    })));
  }
  const adminInquiryDetail=path.match(/^\/staff\/admin\/inquiries\/([a-f0-9-]{36})$/i);
  if(adminInquiryDetail && method==="GET") {
    return json(await transaction(db=>getAdminInquiryDetail(db,actorRequired(actor),idSchema.parse(adminInquiryDetail[1]))));
  }
  if(adminInquiryDetail && method==="PATCH") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>updateAdminInquiry(db,a,idSchema.parse(adminInquiryDetail[1]),b));
  }
  const adminInquiryQuoteDraft=path.match(/^\/staff\/admin\/inquiries\/([a-f0-9-]{36})\/quotes$/i);
  if(adminInquiryQuoteDraft && method==="POST") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>saveStructuredManualQuoteDraft(db,a,idSchema.parse(adminInquiryQuoteDraft[1]),b),201);
  }
  const adminManualQuoteAction=path.match(/^\/staff\/admin\/manual-quotes\/([a-f0-9-]{36})\/(submit|approve-send|withdraw)$/i);
  if(adminManualQuoteAction && method==="POST") {
    const quoteId=idSchema.parse(adminManualQuoteAction[1]);
    const act=adminManualQuoteAction[2];
    if(act==="submit") {
      return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>submitStructuredManualQuote(db,a,quoteId,b));
    }
    if(act==="approve-send") {
      return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>approveAndSendStructuredManualQuote(db,a,quoteId,b,staffSessionHash));
    }
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>withdrawStructuredManualQuote(db,a,quoteId,b));
  }

  // TASK-204: Commerce Domain, Customer Product History, Optional B2B Profile & Receiving Code Protection
  if(method==="GET" && path==="/me/b2b-profile") {
    return json(await transaction(db=>getCustomerB2bProfile(db,actorRequired(actor))));
  }
  if(method==="PUT" && path==="/me/b2b-profile") {
    return extraWrite(req,path,actor,b2bProfileUpdateSchema,(db,a,b)=>updateCustomerB2bProfile(db,a,b));
  }
  if(method==="GET" && path==="/me/product-history") {
    const includeArchived=url.searchParams.get("include_archived")==="1";
    return json(await transaction(db=>listCustomerProductHistory(db,actorRequired(actor),{includeArchived})));
  }
  if(method==="POST" && path==="/me/product-history") {
    return extraWrite(req,path,actor,precipitateHistoryProductSchema,(db,a,b)=>precipitateCustomerProductHistory(db,a,b),201);
  }
  const histSplitMatch=path.match(/^\/me\/product-history\/([a-f0-9-]{36})\/split$/i);
  if(method==="POST" && histSplitMatch) {
    return extraWrite(req,path,actor,splitHistoryProductSchema,(db,a,b)=>splitCustomerProductHistory(db,a,idSchema.parse(histSplitMatch[1]),b),201);
  }
  const histPatchMatch=path.match(/^\/me\/product-history\/([a-f0-9-]{36})$/i);
  if(method==="PATCH" && histPatchMatch) {
    return extraWrite(req,path,actor,updateHistoryProductSchema,(db,a,b)=>updateCustomerProductHistory(db,a,idSchema.parse(histPatchMatch[1]),b));
  }
  // TASK-205: Three-Step Catalog Cart, Eligibility/228A Gates & Product History Reuse
  if(method==="GET" && path==="/me/commerce/catalog") {
    return json(await transaction(db=>getCustomerCommerceCatalog(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/me/commerce/golden-samples") {
    const categorySlug=url.searchParams.get("category_slug")?.trim()||undefined;
    return json(await transaction(db=>listCustomerCallableGoldenSamples(db,actorRequired(actor),categorySlug)));
  }
  if(method==="GET" && path==="/me/reference-samples") {
    return json(await transaction(async db=>({items:await referenceSamples(db,actorRequired(actor))})));
  }
  if(method==="GET" && path==="/me/golden-samples") {
    return json(await transaction(db=>listCustomerGoldenSamples(db,actorRequired(actor))));
  }
  const meGoldenDetail=path.match(/^\/me\/golden-samples\/([a-f0-9-]{36})$/i);
  if(method==="GET" && meGoldenDetail) {
    return json(await transaction(db=>getCustomerGoldenSampleDetail(db,actorRequired(actor),idSchema.parse(meGoldenDetail[1]))));
  }
  const meGoldenContract=path.match(/^\/me\/golden-samples\/([a-f0-9-]{36})\/(contracts|extend)$/i);
  if(method==="POST" && meGoldenContract) {
    const isExtend=meGoldenContract[2].toLowerCase()==="extend";
    return extraWrite(req,path,actor,selectGoldenContractSchema,
      (db,a,b)=>createGoldenCustodyContract(db,a,idSchema.parse(meGoldenContract[1]),isExtend?{...b,contract_kind:"renewal"}:b),201);
  }
  const meGoldenReplace=path.match(/^\/me\/golden-samples\/([a-f0-9-]{36})\/replace$/i);
  if(method==="POST" && meGoldenReplace) {
    return extraWrite(req,path,actor,replaceGoldenBenchmarkSchema,
      (db,a,b)=>replaceGoldenBenchmark(db,a,idSchema.parse(meGoldenReplace[1]),b),201);
  }
  const meGoldenRetire=path.match(/^\/me\/golden-samples\/([a-f0-9-]{36})\/retire$/i);
  if(method==="POST" && meGoldenRetire) {
    return extraWrite(req,path,actor,retireGoldenBenchmarkSchema,
      (db,a,b)=>retireGoldenBenchmark(db,a,idSchema.parse(meGoldenRetire[1]),b));
  }
  const meGoldenRetrieve=path.match(/^\/me\/golden-samples\/([a-f0-9-]{36})\/retrieve$/i);
  if(method==="POST" && meGoldenRetrieve) {
    return extraWrite(req,path,actor,retrieveGoldenBenchmarkSchema,
      (db,a,b)=>requestGoldenBenchmarkRetrieval(db,a,idSchema.parse(meGoldenRetrieve[1]),b));
  }
  if(method==="POST" && path==="/me/draft-claims/preview") {
    csrf(req);
    const a=actorRequired(actor);
    const body=await input(req);
    const browser=getCookie(req,"qcw_browser");
    return privateJson(await transaction(db=>previewAnonymousDraftClaim(db,a,browser,body)));
  }
  if(method==="POST" && path==="/me/draft-claims") {
    csrf(req);
    const a=actorRequired(actor);
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=await input(req);
    const browser=getCookie(req,"qcw_browser");
    const claimed=await transaction(db=>idempotent(db,a.id+":"+path,key,body,()=>claimAnonymousEstimateDraft(db,a,browser,body)));
    const cookiesToSet=(claimed.handoff_mode==="cart" && (body as {preserve_ui_locale?:boolean})?.preserve_ui_locale!==false)
      ? [cookie("qcw_locale",claimed.preserved_locale,31536000)]
      : [];
    return privateJson(claimed,(claimed.idempotent_replay || claimed.handoff_mode==="manual_quote")?200:201,cookiesToSet);
  }
  if(method==="GET" && path==="/me/draft-claims") {
    return privateJson(await transaction(db=>listCustomerDraftClaims(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/me/commerce/carts") {
    return json(await transaction(db=>listCustomerCommerceCarts(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/cart") {
    const requestedCartId=url.searchParams.get("cart_id")?idSchema.parse(url.searchParams.get("cart_id")):undefined;
    return json(await transaction(db=>getActiveCustomerCart(db,actorRequired(actor),requestedCartId)));
  }
  if(method==="POST" && (path==="/cart/from-history" || path==="/me/commerce/carts/from-history")) {
    return extraWrite(req,path,actor,addCartFromHistorySchema,(db,a,b)=>addCartFromProductHistory(db,a,b),201);
  }
  if(method==="POST" && path==="/cart/checkout") {
    return extraWrite(req,path,actor,cartCheckoutSchema,(db,a,b)=>prepareCartCheckout(db,a,b));
  }
  const cartPayMatch=path.match(/^\/cart\/([a-f0-9-]{36})\/pay$/i);
  if(method==="POST" && cartPayMatch) {
    csrf(req,"session");
    const a=actorRequired(actor);
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=cartPayInputSchema.parse(await input(req));
    return json(await executeCartPayment(a,idSchema.parse(cartPayMatch[1]),body,{scope:`${a.id}:POST:${path}`,key}));
  }
  const cartReleaseMatch=path.match(/^\/me\/commerce\/carts\/([a-f0-9-]{36})\/release-expired$/i);
  if(method==="POST" && cartReleaseMatch) {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>releaseExpiredCartCheckout(db,a,idSchema.parse(cartReleaseMatch[1])));
  }
  const orderPayContextMatch=path.match(/^\/orders\/([a-f0-9-]{36})\/payment-context$/i);
  if(method==="GET" && orderPayContextMatch) {
    return json(await transaction(db=>getOrderPaymentContext(db,actorRequired(actor),idSchema.parse(orderPayContextMatch[1]))));
  }
  const orderRenewCartQuoteMatch=path.match(/^\/orders\/([a-f0-9-]{36})\/payment\/renew-cart-quote$/i);
  if(method==="POST" && orderRenewCartQuoteMatch) {
    csrf(req,"session");
    const a=actorRequired(actor);
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=renewCartOrderQuoteSchema.parse(await input(req));
    return json(await executeRenewCartOrderQuote(a,idSchema.parse(orderRenewCartQuoteMatch[1]),body,{scope:`${a.id}:POST:${path}`,key}));
  }
  const orderSendItemsMatch=path.match(/^\/orders\/([a-f0-9-]{36})\/send-items$/i);
  if(method==="GET" && orderSendItemsMatch) {
    return json(await transaction(db=>getOrderSendItemsContext(db,actorRequired(actor),idSchema.parse(orderSendItemsMatch[1]))));
  }
  const orderParcelsMatch=path.match(/^\/orders\/([a-f0-9-]{36})\/parcels$/i);
  if(method==="POST" && orderParcelsMatch) {
    return extraWrite(req,path,actor,registerOrderParcelsInputSchema,(db,a,b)=>registerOrderParcels(db,a,idSchema.parse(orderParcelsMatch[1]),b),201);
  }
  const orderParcelsLinkMatch=path.match(/^\/orders\/([a-f0-9-]{36})\/parcels\/link$/i);
  if(method==="POST" && orderParcelsLinkMatch) {
    return extraWrite(req,path,actor,linkOrderParcelInputSchema,(db,a,b)=>linkExistingParcelToOrderGroups(db,a,idSchema.parse(orderParcelsLinkMatch[1]),b));
  }
  const orderParcelBindingMatch=path.match(/^\/orders\/([a-f0-9-]{36})\/parcels\/([a-f0-9-]{36})\/binding$/i);
  if(method==="PATCH" && orderParcelBindingMatch) {
    return extraWrite(req,path,actor,updateParcelBindingSchema,(db,a,b)=>updateOrderParcelBinding(db,a,idSchema.parse(orderParcelBindingMatch[1]),idSchema.parse(orderParcelBindingMatch[2]),b));
  }
  const orderSendItemsPrefMatch=path.match(/^\/orders\/([a-f0-9-]{36})\/send-items\/preferences$/i);
  if(method==="POST" && orderSendItemsPrefMatch) {
    return extraWrite(req,path,actor,updateSendItemsPreferencesSchema,(db,a,b)=>updateOrderSendItemsPreferences(db,a,idSchema.parse(orderSendItemsPrefMatch[1]),b));
  }
  if(path.includes("/exit-request"))return earlyExitRoutes(req,path,actor);
  const staffPkgAttrMatch=path.match(/^\/staff\/parcels\/([a-f0-9-]{36})\/attribution-requests$/i);
  if(method==="POST" && staffPkgAttrMatch) {
    return extraWrite(req,path,actor,createAttributionRequestSchema,(db,a,b)=>createParcelAttributionRequest(db,a,idSchema.parse(staffPkgAttrMatch[1]),b),201);
  }
  if(method==="GET" && path==="/me/parcel-attribution-requests") {
    return json(await transaction(db=>listCustomerAttributionRequests(db,actorRequired(actor))));
  }
  const resolveAttrMatch=path.match(/^\/me\/parcel-attribution-requests\/([a-f0-9-]{36})\/resolve$/i);
  if(method==="POST" && resolveAttrMatch) {
    return extraWrite(req,path,actor,resolveAttributionRequestSchema,(db,a,b)=>resolveParcelAttributionRequest(db,a,idSchema.parse(resolveAttrMatch[1]),b));
  }
  if(method==="POST" && path==="/me/parcels/claim") {
    if(req.headers.get("content-type")?.startsWith("multipart/form-data")) {
      csrf(req,"session");
      const a=actorRequired(actor);
      const key=idSchema.parse(req.headers.get("idempotency-key"));
      const {form,bytes}=await supportPhotoForm(req);
      const fields=parcelClaimJsonSchema.parse({
        tracking_no:form.get("tracking_no"),
        carrier_code:form.get("carrier_code"),
        advice_id:form.get("advice_id")||undefined,
        note:form.get("note")||undefined,
      });
      const claimed=await transaction(db=>idempotent(db,`${a.id}:/me/parcels/claim`,key,{...fields,proof:hash(bytes)},()=>submitParcelClaim(db,a,fields,bytes)));
      return json(claimed,claimed&&typeof claimed==="object"&&"idempotent_replay" in claimed?200:201);
    }
    return extraWrite(req,path,actor,parcelClaimJsonSchema,(db,a,b)=>submitParcelClaim(db,a,b),201);
  }
  if(method==="GET" && path==="/me/manual-quotes") {
    return privateJson(await transaction(db=>listMyManualQuotes(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/me/manual-quotes/preview") {
    const tokenParam=url.searchParams.get("token")?.trim();
    const quoteIdParam=url.searchParams.get("quote_id")?.trim();
    const quoteNoParam=url.searchParams.get("quote_no")?.trim();
    return privateJson(await transaction(db=>getMyManualQuotePreview(db,actorRequired(actor),{
      ...(tokenParam?{token:z.string().trim().min(32).max(128).parse(tokenParam)}:{}),
      ...(quoteIdParam?{quoteId:idSchema.parse(quoteIdParam)}:{}),
      ...(quoteNoParam?{quoteNo:z.string().trim().min(3).max(64).parse(quoteNoParam)}:{}),
    })));
  }
  const myManualQuoteDetailMatch=path.match(/^\/me\/manual-quotes\/([a-f0-9-]{36})$/i);
  if(method==="GET" && myManualQuoteDetailMatch) {
    return privateJson(await transaction(db=>getMyManualQuotePreview(db,actorRequired(actor),{quoteId:idSchema.parse(myManualQuoteDetailMatch[1])})));
  }
  if(method==="POST" && path==="/me/manual-quotes/accept") {
    csrf(req,"session");
    const a=actorRequired(actor);
    const key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=acceptManualQuoteSchema.parse(await input(req));
    return privateJson(await executeAcceptManualQuote(a,body,{scope:`${a.id}:POST:${path}`,key}));
  }
  const myManualQuoteDeclineMatch=path.match(/^\/me\/manual-quotes\/([a-f0-9-]{36})\/decline$/i);
  if(method==="POST" && myManualQuoteDeclineMatch) {
    return extraWrite(req,path,actor,declineMyManualQuoteSchema,(db,a,b)=>declineMyManualQuote(db,a,idSchema.parse(myManualQuoteDeclineMatch[1]),b));
  }
  if(method==="POST" && path==="/me/commerce/carts") {
    return extraWrite(req,path,actor,createCommerceCartSchema,(db,a,b)=>createCommerceCart(db,a,b),201);
  }
  const cartDetailMatch=path.match(/^\/me\/commerce\/carts\/([a-f0-9-]{36})$/i);
  if(method==="GET" && cartDetailMatch) {
    return json(await transaction(db=>getCommerceCart(db,actorRequired(actor),idSchema.parse(cartDetailMatch[1]))));
  }
  if(method==="PATCH" && cartDetailMatch) {
    return extraWrite(req,path,actor,updateCommerceCartSchema,(db,a,b)=>updateCommerceCart(db,a,idSchema.parse(cartDetailMatch[1]),b));
  }
  if(method==="DELETE" && cartDetailMatch) {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>abandonCustomerCommerceCart(db,a,idSchema.parse(cartDetailMatch[1])));
  }
  const cartGroupMatch=path.match(/^\/me\/commerce\/carts\/([a-f0-9-]{36})\/service-groups$/i);
  if(method==="POST" && cartGroupMatch) {
    return extraWrite(req,path,actor,addCartServiceGroupSchema,(db,a,b)=>addCartServiceGroup(db,a,idSchema.parse(cartGroupMatch[1]),b),201);
  }
  const cartGroupItemMatch=path.match(/^\/me\/commerce\/carts\/([a-f0-9-]{36})\/service-groups\/([a-f0-9-]{36})$/i);
  if(method==="PATCH" && cartGroupItemMatch) {
    return extraWrite(req,path,actor,updateCartServiceGroupSchema,(db,a,b)=>updateCartServiceGroup(db,a,idSchema.parse(cartGroupItemMatch[1]),idSchema.parse(cartGroupItemMatch[2]),b));
  }
  if(method==="DELETE" && cartGroupItemMatch) {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>deleteCartServiceGroup(db,a,idSchema.parse(cartGroupItemMatch[1]),idSchema.parse(cartGroupItemMatch[2])));
  }
  const cartGroupDupMatch=path.match(/^\/me\/commerce\/carts\/([a-f0-9-]{36})\/service-groups\/([a-f0-9-]{36})\/duplicate$/i);
  if(method==="POST" && cartGroupDupMatch) {
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>duplicateCartServiceGroup(db,a,idSchema.parse(cartGroupDupMatch[1]),idSchema.parse(cartGroupDupMatch[2])),201);
  }
  const cartBatchModsMatch=path.match(/^\/me\/commerce\/carts\/([a-f0-9-]{36})\/apply-modules-batch$/i);
  if(method==="POST" && cartBatchModsMatch) {
    return extraWrite(req,path,actor,applyModulesBatchSchema,(db,a,b)=>applyCartModulesBatch(db,a,idSchema.parse(cartBatchModsMatch[1]),b));
  }
  const cartRepriceMatch=path.match(/^\/me\/commerce\/carts\/([a-f0-9-]{36})\/reprice$/i);
  if(method==="POST" && cartRepriceMatch) {
    return extraWrite(req,path,actor,repriceCartSchema,(db,a,b)=>repriceCommerceCart(db,a,idSchema.parse(cartRepriceMatch[1]),b));
  }
  const cartFreezeMatch=path.match(/^\/me\/commerce\/carts\/([a-f0-9-]{36})\/freeze-receivable-link$/i);
  if(method==="POST" && cartFreezeMatch) {
    return extraWrite(req,path,actor,freezeCartQuoteReceivableLinkSchema,(db,a,b)=>freezeCommerceQuoteReceivableLink(db,a,idSchema.parse(cartFreezeMatch[1]),b),201);
  }
  const adminCustB2bMatch=path.match(/^\/staff\/admin\/customers\/([a-f0-9-]{36})\/b2b-profile$/i);
  if(method==="GET" && adminCustB2bMatch) {
    return json(await transaction(db=>getAdminCustomerB2bProfile(db,actorRequired(actor),idSchema.parse(adminCustB2bMatch[1]))));
  }

  // Wave 47 Customer Address Book, Immutable Dispatch Snapshots & Safe Staff Copy (TASK-222)
  if(method==="GET" && path==="/me/addresses") {
    return json(await transaction(db=>listCustomerAddresses(db,actorRequired(actor),{
      address_type:url.searchParams.get("address_type")??undefined,
      include_archived:url.searchParams.get("include_archived")==="true",
    })));
  }
  if(method==="POST" && path==="/me/addresses/parse") {
    csrf(req,"session");
    const a=actorRequired(actor);
    const body=await input(req);
    return json(await transaction(db=>parseCustomerAddress(db,a,body)));
  }
  if(method==="POST" && path==="/me/addresses") {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>createCustomerAddress(db,a,b),201);
  }
  const myAddressDetailMatch=path.match(/^\/me\/addresses\/([a-f0-9-]{36})$/i);
  if(method==="GET" && myAddressDetailMatch) {
    return json(await transaction(db=>getCustomerAddressDetail(db,actorRequired(actor),idSchema.parse(myAddressDetailMatch[1]))));
  }
  if(method==="PATCH" && myAddressDetailMatch) {
    return extraWrite(req,path,actor,z.record(z.string(),z.unknown()),(db,a,b)=>updateCustomerAddress(db,a,idSchema.parse(myAddressDetailMatch[1]),b));
  }
  const myAddressDefaultMatch=path.match(/^\/me\/addresses\/([a-f0-9-]{36})\/default$/i);
  if(method==="POST" && myAddressDefaultMatch) {
    return extraWrite(req,path,actor,setDefaultForwarderSchema,(db,a,b)=>setDefaultForwarderAddress(db,a,idSchema.parse(myAddressDefaultMatch[1]),b));
  }
  const myAddressArchiveMatch=path.match(/^\/me\/addresses\/([a-f0-9-]{36})\/archive$/i);
  if(method==="POST" && myAddressArchiveMatch) {
    return extraWrite(req,path,actor,archiveCustomerAddressSchema,(db,a,b)=>archiveCustomerAddress(db,a,idSchema.parse(myAddressArchiveMatch[1]),b));
  }
  if(method==="POST" && path==="/me/dispositions") {
    return extraWrite(req,path,actor,z.object({
      item_id:idSchema,
      order_id:idSchema.optional(),
      action:z.enum(["to_forwarder","to_domestic_address","return_to_seller","retain","reserve_reference"]),
      address_book_id:idSchema.optional(),
      address_snapshot_id:idSchema.optional(),
      destination:z.object({
        recipient:z.string().trim().min(1).max(120),
        phone:z.string().trim().min(1).max(40),
        address:z.string().trim().min(1).max(500),
      }).optional(),
      terms_version_id:idSchema,
      return_info:z.record(z.string(),z.unknown()).optional(),
      days:z.number().int().min(1).max(365).optional(),
      condition_note:z.string().max(500).optional(),
    }),(db,a,b)=>instruct(db,a,b.item_id,b,b.order_id),201);
  }
  const staffCopyAddrSnapMatch=path.match(/^\/staff\/addresses\/snapshots\/([a-f0-9-]{36})\/copy$/i);
  if(method==="POST" && staffCopyAddrSnapMatch) {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const data=staffCopyAddressSchema.parse(await input(req));
    return privateJson(await transaction(db=>staffCopyAddressSnapshot(db,a,idSchema.parse(staffCopyAddrSnapMatch[1]),data,key)));
  }
  const staffOrgAddressesMatch=path.match(/^\/staff\/orgs\/([a-f0-9-]{36})\/addresses$/i);
  if(method==="GET" && staffOrgAddressesMatch) {
    return json(await transaction(db=>listStaffOrgAddressSnapshots(db,actorRequired(actor),idSchema.parse(staffOrgAddressesMatch[1]))));
  }
  const adminCustRestrictMatch=path.match(/^\/staff\/admin\/customers\/([a-f0-9-]{36})\/restriction$/i);
  if(method==="PATCH" && adminCustRestrictMatch) {
    return extraWrite(req,path,actor,staffCustomerRestrictionSchema,(db,a,b)=>updateAdminCustomerRestriction(db,a,idSchema.parse(adminCustRestrictMatch[1]),b,staffSessionHash));
  }
  const adminCustRotateMatch=path.match(/^\/staff\/admin\/customers\/([a-f0-9-]{36})\/receiving-code\/rotate$/i);
  if(method==="POST" && adminCustRotateMatch) {
    return extraWrite(req,path,actor,rotateReceivingCodeSchema.omit({org_id:true}),(db,a,b)=>rotateCustomerReceivingCode(db,a,{...b,org_id:idSchema.parse(adminCustRotateMatch[1])},staffSessionHash));
  }
  if(method==="GET" && path==="/staff/admin/receiving-codes/resolve") {
    const codeParam=z.string().trim().min(4).max(64).parse(url.searchParams.get("code")??"");
    return json(await transaction(db=>resolveReceivingCodeAttribution(db,actorRequired(actor),codeParam)));
  }

  const custInstrDetail=path.match(/^\/me\/instructions\/([a-f0-9-]{36})$/i);
  if(method==="GET" && custInstrDetail) {
    return json(await transaction(db=>getCustomerInstructionDetail(db,actorRequired(actor),idSchema.parse(custInstrDetail[1]))));
  }
  const custInstrClarify=path.match(/^\/me\/instructions\/([a-f0-9-]{36})\/clarify$/i);
  if(method==="POST" && custInstrClarify) {
    return extraWrite(req,path,actor,clarifyInstructionSchema,(db,a,b)=>respondToInstructionClarification(db,a,idSchema.parse(custInstrClarify[1]),b));
  }
  const custInstrAuthorize=path.match(/^\/me\/instructions\/([a-f0-9-]{36})\/authorize$/i);
  if(method==="POST" && custInstrAuthorize) {
    return extraWrite(req,path,actor,authorizeInstructionSchema,(db,a,b)=>authorizeOrderInstruction(db,a,idSchema.parse(custInstrAuthorize[1]),b));
  }
  const custInstrCancel=path.match(/^\/me\/instructions\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && custInstrCancel) {
    return extraWrite(req,path,actor,cancelInstructionSchema,(db,a,b)=>cancelOrderInstruction(db,a,idSchema.parse(custInstrCancel[1]),b));
  }
  if(method==="GET" && path==="/staff/instructions") {
    const q={
      status:url.searchParams.get("status")??undefined,
      order_id:url.searchParams.get("order_id")??undefined,
      q:url.searchParams.get("q")??undefined,
    };
    return json(await transaction(db=>listStaffInstructions(db,actorRequired(actor),q)));
  }
  const staffInstrDetail=path.match(/^\/staff\/instructions\/([a-f0-9-]{36})$/i);
  if(method==="GET" && staffInstrDetail) {
    return json(await transaction(db=>getStaffInstructionDetail(db,actorRequired(actor),idSchema.parse(staffInstrDetail[1]))));
  }
  const staffInstrTr=path.match(/^\/staff\/instructions\/([a-f0-9-]{36})\/translations$/i);
  if(method==="POST" && staffInstrTr) {
    return extraWrite(req,path,actor,staffSaveTranslationSchema,(db,a,b)=>saveManualInstructionTranslation(db,a,idSchema.parse(staffInstrTr[1]),b),201);
  }
  const staffInstrClarify=path.match(/^\/staff\/instructions\/([a-f0-9-]{36})\/clarification$/i);
  if(method==="POST" && staffInstrClarify) {
    return extraWrite(req,path,actor,staffClarificationSchema,(db,a,b)=>requestInstructionClarification(db,a,idSchema.parse(staffInstrClarify[1]),b));
  }
  const staffInstrAssess=path.match(/^\/staff\/instructions\/([a-f0-9-]{36})\/assess$/i);
  if(method==="POST" && staffInstrAssess) {
    return extraWrite(req,path,actor,staffAssessInstructionSchema,(db,a,b)=>assessOrderInstruction(db,a,idSchema.parse(staffInstrAssess[1]),b,staffSessionHash));
  }
  const staffInstrSupersede=path.match(/^\/staff\/instructions\/([a-f0-9-]{36})\/supersede$/i);
  if(method==="POST" && staffInstrSupersede) {
    return extraWrite(req,path,actor,staffSupersedeInstructionSchema,(db,a,b)=>supersedeOrderInstruction(db,a,idSchema.parse(staffInstrSupersede[1]),b));
  }
  const staffInstrApplyPreview=path.match(/^\/staff\/instructions\/([a-f0-9-]{36})\/apply-preview$/i);
  if(method==="GET" && staffInstrApplyPreview) {
    return json(await transaction(db=>previewInstructionApplication(db,actorRequired(actor),idSchema.parse(staffInstrApplyPreview[1]))));
  }
  const staffInstrApply=path.match(/^\/staff\/instructions\/([a-f0-9-]{36})\/apply$/i);
  if(method==="POST" && staffInstrApply) {
    return extraWrite(req,path,actor,applyInstructionSchema,(db,a,b)=>applyOrderInstructionToTasks(db,a,idSchema.parse(staffInstrApply[1]),b));
  }
  const staffTaskInstrAck=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/instructions\/([a-f0-9-]{36})\/acknowledge$/i);
  if(method==="POST" && staffTaskInstrAck) {
    return extraWrite(req,path,actor,acknowledgeTaskInstructionSchema,(db,a,b)=>acknowledgeTaskInstruction(db,a,idSchema.parse(staffTaskInstrAck[1]),idSchema.parse(staffTaskInstrAck[2]),b));
  }
  const staffOrderProposeInstr=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/instructions\/propose$/i);
  if(method==="POST" && staffOrderProposeInstr) {
    return extraWrite(req,path,actor,proposeStaffInstructionSchema,(db,a,b)=>proposeStaffOrderInstruction(db,a,idSchema.parse(staffOrderProposeInstr[1]),b),201);
  }

  // Wave 41 Label Templates, Printer Devices & Print Job Center (TASK-216A)
  if(method==="GET" && path==="/staff/admin/label-templates") {
    return json(await transaction(db=>listLabelTemplates(db,actorRequired(actor),{
      label_type:url.searchParams.get("label_type")??undefined,
      status:url.searchParams.get("status")??undefined,
    })));
  }
  if(method==="POST" && path==="/staff/admin/label-templates") {
    return extraWrite(req,path,actor,z.any(),(db,a,b)=>createLabelTemplate(db,a,b),201);
  }
  const tplDetailRoute=path.match(/^\/staff\/admin\/label-templates\/([a-f0-9-]{36})$/i);
  if(method==="GET" && tplDetailRoute) {
    return json(await transaction(db=>getLabelTemplateDetail(db,actorRequired(actor),idSchema.parse(tplDetailRoute[1]))));
  }
  const tplDraftRoute=path.match(/^\/staff\/admin\/label-templates\/([a-f0-9-]{36})\/versions$/i);
  if(method==="POST" && tplDraftRoute) {
    return extraWrite(req,path,actor,z.object({base_version_id:idSchema.optional()}),(db,a,b)=>createTemplateDraftVersion(db,a,idSchema.parse(tplDraftRoute[1]),b.base_version_id),201);
  }
  const tplCloneRoute=path.match(/^\/staff\/admin\/label-templates\/([a-f0-9-]{36})\/clone$/i);
  if(method==="POST" && tplCloneRoute) {
    return extraWrite(req,path,actor,z.object({template_code:z.string().trim().min(3).max(64),name_zh:z.string().trim().optional(),name_en:z.string().trim().optional()}),
      (db,a,b)=>cloneLabelTemplate(db,a,idSchema.parse(tplCloneRoute[1]),b),201);
  }
  const tplTestPrintRoute=path.match(/^\/staff\/admin\/label-templates\/([a-f0-9-]{36})\/test-print$/i);
  if(method==="POST" && tplTestPrintRoute) {
    return extraWrite(req,path,actor,z.object({version_id:idSchema.optional()}),(db,a,b)=>testPrintLabelTemplate(db,a,idSchema.parse(tplTestPrintRoute[1]),b.version_id),201);
  }
  const tplVerUpdateRoute=path.match(/^\/staff\/admin\/label-templates\/versions\/([a-f0-9-]{36})$/i);
  if(method==="PATCH" && tplVerUpdateRoute) {
    return extraWrite(req,path,actor,z.any(),(db,a,b)=>updateTemplateDraftVersion(db,a,idSchema.parse(tplVerUpdateRoute[1]),b));
  }
  const tplVerPublishRoute=path.match(/^\/staff\/admin\/label-templates\/versions\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && tplVerPublishRoute) {
    return extraWrite(req,path,actor,z.object({}).optional(),(db,a)=>publishTemplateVersion(db,a,idSchema.parse(tplVerPublishRoute[1])));
  }
  const tplVerArchiveRoute=path.match(/^\/staff\/admin\/label-templates\/versions\/([a-f0-9-]{36})\/archive$/i);
  if(method==="POST" && tplVerArchiveRoute) {
    return extraWrite(req,path,actor,z.object({}).optional(),(db,a)=>archiveTemplateVersion(db,a,idSchema.parse(tplVerArchiveRoute[1])));
  }

  if(method==="GET" && path==="/staff/admin/printers") {
    const whId=url.searchParams.get("warehouse_id");
    return json(await transaction(db=>listPrinterDevices(db,actorRequired(actor),whId?idSchema.parse(whId):null)));
  }
  const printerCfgRoute=path.match(/^\/staff\/admin\/printers\/([a-f0-9-]{36})\/config$/i);
  if(method==="PUT" && printerCfgRoute) {
    return extraWrite(req,path,actor,z.any(),(db,a,b)=>upsertPrinterDeviceConfig(db,a,idSchema.parse(printerCfgRoute[1]),b));
  }
  const printerPairRoute=path.match(/^\/staff\/admin\/printers\/([a-f0-9-]{36})\/pair-bridge$/i);
  if(method==="POST" && printerPairRoute) {
    return extraWrite(req,path,actor,z.object({ttl_minutes:z.number().int().min(5).max(60).optional()}),
      (db,a,b)=>pairPrinterBridge(db,a,idSchema.parse(printerPairRoute[1]),b.ttl_minutes),201);
  }

  if(method==="GET" && path==="/staff/print-jobs") {
    return json(await transaction(db=>listPrintJobs(db,actorRequired(actor),{
      status:url.searchParams.get("status")??undefined,
      label_type:url.searchParams.get("label_type")??undefined,
    })));
  }
  if(method==="POST" && path==="/staff/print-jobs") {
    return extraWrite(req,path,actor,z.any(),(db,a,b)=>createPrintJob(db,a,b),201);
  }
  const pjDetailRoute=path.match(/^\/staff\/print-jobs\/([a-f0-9-]{36})$/i);
  if(method==="GET" && pjDetailRoute) {
    return json(await transaction(db=>getPrintJobDetail(db,actorRequired(actor),idSchema.parse(pjDetailRoute[1]))));
  }
  const pjAckRoute=path.match(/^\/staff\/print-jobs\/([a-f0-9-]{36})\/bridge-ack$/i);
  if(method==="POST" && pjAckRoute) {
    return extraWrite(req,path,actor,bridgeAckSchema,(db,a,b)=>recordBridgeAck(db,a,idSchema.parse(pjAckRoute[1]),b));
  }
  const pjRetryRoute=path.match(/^\/staff\/print-jobs\/([a-f0-9-]{36})\/retry-failed$/i);
  if(method==="POST" && pjRetryRoute) {
    return extraWrite(req,path,actor,z.object({}).optional(),(db,a)=>retryFailedPrintJobItems(db,a,idSchema.parse(pjRetryRoute[1])));
  }
  const pjCancelRoute=path.match(/^\/staff\/print-jobs\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && pjCancelRoute) {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().max(300).optional()}),
      (db,a,b)=>cancelPrintJob(db,a,idSchema.parse(pjCancelRoute[1]),b.reason));
  }
  const pjReprintRoute=path.match(/^\/staff\/print-jobs\/([a-f0-9-]{36})\/reprint$/i);
  if(method==="POST" && pjReprintRoute) {
    return extraWrite(req,path,actor,reprintJobSchema,(db,a,b)=>reprintPrintJobItems(db,a,idSchema.parse(pjReprintRoute[1]),b),201);
  }
  const pjReadbackRoute=path.match(/^\/staff\/print-jobs\/([a-f0-9-]{36})\/readback$/i);
  if(method==="POST" && pjReadbackRoute) {
    return extraWrite(req,path,actor,jobReadbackSchema,(db,a,b)=>verifyPrintJobReadback(db,a,idSchema.parse(pjReadbackRoute[1]),b));
  }
  const pjVoidItemRoute=path.match(/^\/staff\/print-jobs\/items\/([a-f0-9-]{36})\/void$/i);
  if(method==="POST" && pjVoidItemRoute) {
    return extraWrite(req,path,actor,voidPrintItemSchema,(db,a,b)=>voidPrintJobItem(db,a,idSchema.parse(pjVoidItemRoute[1]),b));
  }

  // Wave 42 Receiving, Unpacking, Identification & Readback (TASK-211 / E454–E459)
  if(method==="GET" && path==="/staff/receiving/workbench") {
    const whId=url.searchParams.get("warehouse_id");
    return json(await transaction(db=>getReceivingWorkbenchState(db,actorRequired(actor),{
      warehouse_id:whId?idSchema.parse(whId):undefined,
    })));
  }
  if(method==="POST" && path==="/staff/receiving/sessions") {
    return extraWrite(req,path,actor,startSessionSchema,(db,a,b)=>startReceivingSession(db,a,b),201);
  }
  const recvSessCloseRoute=path.match(/^\/staff\/receiving\/sessions\/([a-f0-9-]{36})\/close$/i);
  if(method==="POST" && recvSessCloseRoute) {
    return extraWrite(req,path,actor,closeSessionSchema,(db,a,b)=>closeReceivingSession(db,a,idSchema.parse(recvSessCloseRoute[1]),b));
  }
  const recvSessScanRoute=path.match(/^\/staff\/receiving\/sessions\/([a-f0-9-]{36})\/scan$/i);
  if(method==="POST" && recvSessScanRoute) {
    return extraWrite(req,path,actor,scanCodeSchema,(db,a,b)=>scanReceivingCode(db,a,idSchema.parse(recvSessScanRoute[1]),b));
  }
  if(method==="POST" && path==="/staff/receiving/check-in") {
    return extraWrite(req,path,actor,continuousCheckInSchema,(db,a,b)=>continuousCheckInParcel(db,a,b),201);
  }
  const recvPkgUnpackRoute=path.match(/^\/staff\/receiving\/packages\/([a-f0-9-]{36})\/unpack$/i);
  if(method==="POST" && recvPkgUnpackRoute) {
    return parcelReceiptWrite(req,path,actor,recvPkgUnpackRoute[1],unpackPackageSchema,unpackPackageWithComponents,201);
  }
  const pkgIdentifyRoute=path.match(/^\/staff\/packages\/([a-f0-9-]{36})\/identify$/i);
  if(method==="GET" && pkgIdentifyRoute) {
    return json(await transaction(db=>getPackageIdentificationWorkspace(db,actorRequired(actor),idSchema.parse(pkgIdentifyRoute[1]))));
  }
  if(method==="POST" && pkgIdentifyRoute) {
    return parcelReceiptWrite(req,path,actor,pkgIdentifyRoute[1],batchIdentifySchema,batchIdentifyPackageItems);
  }
  const recvPkgExcRoute=path.match(/^\/staff\/receiving\/packages\/([a-f0-9-]{36})\/exceptions$/i);
  if(method==="POST" && recvPkgExcRoute) {
    return parcelReceiptWrite(req,path,actor,recvPkgExcRoute[1],recordReceivingExceptionSchema,recordReceivingException,201);
  }
  const recvExcResolveRoute=path.match(/^\/staff\/receiving\/exceptions\/([a-f0-9-]{36})\/resolve$/i);
  if(method==="POST" && recvExcResolveRoute) {
    const exceptionId=idSchema.parse(recvExcResolveRoute[1]);
    return scopedReceivingReceiptWrite(req,path,actor,resolveReceivingExceptionSchema,
      ["receiver","warehouse_admin","support","super_admin"],
      async db=>{
        const relation=await one<{package_id:string}>(db,
          "SELECT package_id FROM receiving_exceptions WHERE id=$1",[exceptionId]);
        const parcel=await one<{warehouse_id:string|null;location_id:string|null}>(db,
          "SELECT warehouse_id,location_id FROM packages WHERE id=$1 FOR SHARE",[relation.package_id]);
        const exception=await one<{warehouse_id:string|null}>(db,
          "SELECT warehouse_id FROM receiving_exceptions WHERE id=$1 AND package_id=$2 FOR SHARE",
          [exceptionId,relation.package_id]);
        return async current=>{
          const {warehouseId}=await assertIntakeParcelAccess(db,current,parcel);
          guard(!exception.warehouse_id||exception.warehouse_id===warehouseId,
            "NOT_FOUND","Receiving exception not found.",404);
        };
      },
      (db,a,b)=>resolveReceivingException(db,a,exceptionId,b));
  }
  if(method==="POST" && path==="/staff/receiving/readback") {
    return scopedReceivingReceiptWrite(req,path,actor,verifyReceivingReadbackSchema,
      ["receiver","warehouse_admin","inspector","super_admin"],
      async (db,body)=>{
        const parcel=body.package_id ? await one<{warehouse_id:string|null;location_id:string|null}>(db,
          "SELECT warehouse_id,location_id FROM packages WHERE id=$1 FOR SHARE",[body.package_id]) : null;
        // Print jobs retain the warehouse assigned at creation. Do not take
        // a second row lock in the parcel-to-print ordering on a receipt read.
        const job=body.print_job_id ? await one<{warehouse_id:string|null}>(db,
          "SELECT warehouse_id FROM label_print_jobs WHERE id=$1",[body.print_job_id]) : null;
        return current=>assertReceivingReadbackAccess(db,current,parcel,job);
      },
      verifyReceivingReadback);
  }

  // Wave 43 Physical Sampling Plans & Batch Task Compilation Routes (TASK-210)
  if(method==="GET" && path==="/staff/sampling-plans/context") {
    return json(await transaction(db=>getSamplingContext(db,actorRequired(actor),{
      order_id:url.searchParams.get("order_id")??undefined,
      package_id:url.searchParams.get("package_id")??undefined,
    })));
  }
  if(method==="POST" && path==="/staff/sampling-plans/preview") {
    csrf(req);
    const a=actorRequired(actor);
    const data=samplingPreviewSchema.parse(await input(req));
    return json(await transaction(db=>previewSamplingPlan(db,a,data)));
  }
  if(method==="POST" && path==="/staff/sampling-plans/lock") {
    return extraWrite(req,path,actor,lockSamplingPlanSchema,(db,a,b)=>lockSamplingPlan(db,a,b),201);
  }
  if(method==="POST" && path==="/staff/sampling-plans/carton-tasks") {
    return extraWrite(req,path,actor,createCartonInspectionSchema,createCartonInspection,201);
  }
  const sampDetailRoute=path.match(/^\/staff\/sampling-plans\/([a-f0-9-]{36})$/i);
  if(method==="GET" && sampDetailRoute) {
    return json(await transaction(db=>getSamplingPlanDetail(db,actorRequired(actor),idSchema.parse(sampDetailRoute[1]))));
  }
  const sampReplaceRoute=path.match(/^\/staff\/sampling-plans\/([a-f0-9-]{36})\/replace$/i);
  if(method==="POST" && sampReplaceRoute) {
    return extraWrite(req,path,actor,replaceSamplingItemSchema,(db,a,b)=>replaceSamplingPlanItem(db,a,idSchema.parse(sampReplaceRoute[1]),b));
  }
  const sampCancelRoute=path.match(/^\/staff\/sampling-plans\/([a-f0-9-]{36})\/cancel$/i);
  if(method==="POST" && sampCancelRoute) {
    return extraWrite(req,path,actor,cancelSamplingPlanSchema,(db,a,b)=>cancelSamplingPlan(db,a,idSchema.parse(sampCancelRoute[1]),b));
  }
  const sampCompileRoute=path.match(/^\/staff\/sampling-plans\/([a-f0-9-]{36})\/compile$/i);
  if(method==="POST" && sampCompileRoute) {
    return extraWrite(req,path,actor,compileSamplingBatchSchema,(db,a,b)=>compileSamplingPlanBatch(db,a,idSchema.parse(sampCompileRoute[1]),b));
  }
  const orderScopeRecRoute=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/scope-reconciliation$/i);
  if(method==="GET" && orderScopeRecRoute) {
    return json(await transaction(db=>getOrderScopeReconciliation(db,actorRequired(actor),idSchema.parse(orderScopeRecRoute[1]))));
  }
  if(method==="GET" && path==="/staff/queue") {
    return json(await transaction(db=>listStaffQueue(db,actorRequired(actor),{
      warehouse_id:url.searchParams.get("warehouse_id")??undefined,
      service_type:url.searchParams.get("service_type")??undefined,
      state:url.searchParams.get("state")??undefined,
      limit:url.searchParams.get("limit")??undefined,
    })));
  }
  const custOrderExcRoute=path.match(/^\/orders\/([A-Za-z0-9-]+)\/exceptions\/([a-f0-9-]{36})$/i);
  if(method==="GET" && custOrderExcRoute) {
    return json(await transaction(db=>getCustomerOrderExceptionDetail(db,actorRequired(actor),custOrderExcRoute[1],idSchema.parse(custOrderExcRoute[2]))));
  }

  // Wave 48 Unified Five-Mode Freight Engine (TASK-223)
  if(method==="GET" && path==="/public/shipping-rates/templates") {
    return json(await transaction(db=>listPublicFreightTemplates(db,false)));
  }
  if(method==="POST" && path==="/public/shipping-rates/calculate") {
    csrf(req,actor?"session":"origin_only");
    const rateKey=idSchema.safeParse(getCookie(req,"qcw_browser")).data
      ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      ?? "anon-public";
    assertPublicEstimateRateLimit(rateKey);
    const data=calculateFreightInputSchema.parse(await input(req));
    return json(await transaction(db=>calculatePublicFreightPreview(db,data)));
  }
  if(method==="GET" && path==="/me/shipping-rates/templates") {
    const a=actorRequired(actor);
    guard(a.kind==="customer","FORBIDDEN","Customer account required.",403);
    return json(await transaction(db=>listPublicFreightTemplates(db,false)));
  }
  if(method==="POST" && path==="/me/shipping-rates/calculate") {
    csrf(req,"session");
    const a=actorRequired(actor);
    const data=calculateFreightInputSchema.parse(await input(req));
    return json(await transaction(db=>calculateCustomerFreightEstimate(db,a,data)));
  }
  if(method==="GET" && path==="/staff/admin/freight/overview") {
    return json(await transaction(db=>getAdminFreightOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/freight/fx-rates") {
    return extraWrite(req,path,actor,publishFreightFxSchema,(db,a,b)=>publishFreightFxRate(db,a,b,staffSessionHash),201);
  }
  if(method==="POST" && path==="/staff/admin/freight/zones") {
    return extraWrite(req,path,actor,createDeliveryZoneSchema,(db,a,b)=>createFreightDeliveryZone(db,a,b,staffSessionHash),201);
  }
  if(method==="POST" && path==="/staff/admin/freight/templates") {
    return extraWrite(req,path,actor,createFreightTemplateSchema,(db,a,b)=>createFreightTemplateWithDraft(db,a,b,staffSessionHash),201);
  }
  const freightTplVerRoute=path.match(/^\/staff\/admin\/freight\/templates\/([a-f0-9-]{36})\/versions$/i);
  if(method==="POST" && freightTplVerRoute) {
    return extraWrite(req,path,actor,freightVersionDraftInputSchema,(db,a,b)=>createFreightVersionDraft(db,a,idSchema.parse(freightTplVerRoute[1]),b,staffSessionHash),201);
  }
  const freightVerSubmitRoute=path.match(/^\/staff\/admin\/freight\/versions\/([a-f0-9-]{36})\/submit$/i);
  if(method==="POST" && freightVerSubmitRoute) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>submitFreightVersionDraft(db,a,idSchema.parse(freightVerSubmitRoute[1]),staffSessionHash));
  }
  const freightVerPublishRoute=path.match(/^\/staff\/admin\/freight\/versions\/([a-f0-9-]{36})\/publish$/i);
  if(method==="POST" && freightVerPublishRoute) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>publishFreightVersion(db,a,idSchema.parse(freightVerPublishRoute[1]),staffSessionHash));
  }
  if(method==="POST" && path==="/staff/admin/freight/calculate") {
    csrf(req);
    const a=actorRequired(actor);
    const data=calculateFreightInputSchema.parse(await input(req));
    return json(await transaction(db=>calculateStaffFreightPreview(db,a,data)));
  }
  const staffFreightQuoteBatchRoute=path.match(/^\/staff\/freight\/batches\/([a-f0-9-]{36})\/quote$/i);
  if(method==="POST" && staffFreightQuoteBatchRoute) {
    return extraWrite(req,path,actor,formalBatchFreightQuoteSchema,(db,a,b)=>issueFormalDispatchFreightQuote(db,a,idSchema.parse(staffFreightQuoteBatchRoute[1]),b),201);
  }

  // Wave 49 Early Wireless Capture Technical Verification & Decision Gate (TASK-189A)
  if(method==="GET" && path==="/staff/admin/capture-verification/overview") {
    return json(await transaction(db=>getCaptureTechVerificationOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/capture-verification/probe-command") {
    return extraWrite(req,path,actor,issueProbeCommandInputSchema,(db,a,b)=>issueIsolatedCaptureProbeCommand(db,a,b),201);
  }
  if(method==="POST" && path==="/staff/admin/capture-verification/runs") {
    return extraWrite(req,path,actor,recordVerificationRunInputSchema,(db,a,b)=>recordCaptureTechVerificationRun(db,a,b,staffSessionHash),201);
  }
  if(method==="POST" && path==="/staff/admin/capture-verification/decisions") {
    return extraWrite(req,path,actor,recordRouteDecisionInputSchema,(db,a,b)=>recordCaptureRouteDecision(db,a,b,staffSessionHash),201);
  }

  const wirelessCapture=await handleWirelessCaptureRoutes(req,path,url,actor,staffSessionHash);
  if(wirelessCapture)return wirelessCapture;

  // Wave 51 Embedded PC Multi-Phone Capture Console (TASK-213)
  if(method==="GET" && path==="/staff/capture/console/preferences") {
    const wsScope=url.searchParams.get("workstation_scope")??"*";
    return json(await transaction(db=>getCaptureConsolePreferences(db,actorRequired(actor),wsScope==="*"?"*":idSchema.parse(wsScope))));
  }
  if(method==="PUT" && path==="/staff/capture/console/preferences") {
    return extraWrite(req,path,actor,consolePreferencesSchema,(db,a,b)=>saveCaptureConsolePreferences(db,a,b));
  }
  if(method==="GET" && path==="/staff/capture/console/context") {
    const ws=url.searchParams.get("workstation_id");
    const task=url.searchParams.get("inspection_task_id");
    const preset=url.searchParams.get("preset_code")??undefined;
    return json(await transaction(db=>getPcCaptureConsoleContext(db,actorRequired(actor),{
      workstation_id:ws?idSchema.parse(ws):undefined,
      inspection_task_id:task?idSchema.parse(task):undefined,
      preset_code:preset,
    })));
  }
  if(method==="POST" && path==="/staff/capture/console/shutter") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=triggerConsoleShutterSchema.parse(await input(req));
    const res=await staffControlOnce(req,path,a,key,data,db=>triggerPcConsoleShutter(db,a,data)) as {replayed?:boolean};
    return json(res,res.replayed?200:201);
  }
  const capBurstStop=path.match(/^\/staff\/capture\/console\/bursts\/([a-f0-9-]{36})\/stop$/i);
  if(method==="POST" && capBurstStop) {
    return staffControlWrite(req,path,actor,z.object({}),(db,a)=>stopPcConsoleBurst(db,a,idSchema.parse(capBurstStop[1])));
  }
  const capVideoStop=path.match(/^\/staff\/capture\/console\/videos\/([a-f0-9-]{36})\/stop$/i);
  if(method==="POST" && capVideoStop) {
    return staffControlWrite(req,path,actor,stopConsoleVideoSchema,(db,a,b)=>stopPcConsoleVideo(db,a,idSchema.parse(capVideoStop[1]),b));
  }
  if(method==="POST" && path==="/staff/capture/console/gallery-imports") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=requestGalleryImportSchema.parse(await input(req));
    const res=await staffControlOnce(req,path,a,key,data,db=>requestPhoneGalleryImport(db,a,data)) as {replayed?:boolean};
    return json(res,res.replayed?200:201);
  }
  const capGalleryRespond=path.match(/^\/staff\/capture\/console\/gallery-imports\/([a-f0-9-]{36})\/respond$/i);
  if(method==="POST" && capGalleryRespond) {
    return staffControlWrite(req,path,actor,respondGalleryImportSchema,(db,a,b)=>respondPhoneGalleryImport(db,a,idSchema.parse(capGalleryRespond[1]),b));
  }
  const capCamControls=path.match(/^\/staff\/capture\/console\/sessions\/([a-f0-9-]{36})\/camera-controls$/i);
  if(method==="POST" && capCamControls) {
    return staffControlWrite(req,path,actor,cameraControlAdjustmentSchema,(db,a,b)=>sendCameraControlAdjustment(db,a,idSchema.parse(capCamControls[1]),b));
  }

  // Wave 52 Non-Destructive Evidence Photo Editor & D01 Defect Findings (TASK-215)
  const taskDefectsRoute=path.match(/^\/staff\/inspection-tasks\/([a-f0-9-]{36})\/defects$/i);
  if(taskDefectsRoute && method==="GET") {
    return json(await transaction(db=>listTaskDefects(db,actorRequired(actor),idSchema.parse(taskDefectsRoute[1]))));
  }
  if(taskDefectsRoute && method==="POST") {
    return extraWrite(req,path,actor,createDefectSchema,(db,a,b)=>createInspectionDefect(db,a,idSchema.parse(taskDefectsRoute[1]),b),201);
  }
  const defectRoute=path.match(/^\/staff\/defects\/([a-f0-9-]{36})$/i);
  if(defectRoute && method==="PATCH") {
    return extraWrite(req,path,actor,updateDefectSchema,(db,a,b)=>updateInspectionDefect(db,a,idSchema.parse(defectRoute[1]),b));
  }
  const defectEvRoute=path.match(/^\/staff\/defects\/([a-f0-9-]{36})\/evidence$/i);
  if(defectEvRoute && method==="POST") {
    return extraWrite(req,path,actor,linkDefectEvidenceSchema,(db,a,b)=>linkDefectEvidence(db,a,idSchema.parse(defectEvRoute[1]),b),201);
  }
  const photoEditorCtxRoute=path.match(/^\/staff\/evidence\/([a-f0-9-]{36})\/editor$/i);
  if(photoEditorCtxRoute && method==="GET") {
    return json(await transaction(db=>getPhotoEditorContext(db,actorRequired(actor),idSchema.parse(photoEditorCtxRoute[1]))));
  }
  const photoEditsRoute=path.match(/^\/staff\/evidence\/([a-f0-9-]{36})\/edits$/i);
  if(photoEditsRoute && method==="POST") {
    return extraWrite(req,path,actor,savePhotoEditDraftSchema,(db,a,b)=>savePhotoEditDraft(db,a,idSchema.parse(photoEditsRoute[1]),b));
  }
  const photoRenderRoute=path.match(/^\/staff\/evidence\/edits\/([a-f0-9-]{36})\/render$/i);
  if(photoRenderRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),eid=idSchema.parse(photoRenderRoute[1]);
    const res=await transaction(db=>idempotent(db,a.id+":"+path,key,{edit_id:eid},()=>renderPhotoEditVersion(db,a,eid))) as {failed?:boolean;status?:number;error?:unknown;edit_version?:unknown};
    if(res.failed) return json({error:res.error,edit_version:res.edit_version},res.status??502);
    return json(res,200);
  }
  const photoQaReturnRoute=path.match(/^\/staff\/evidence\/edits\/([a-f0-9-]{36})\/qa-return$/i);
  if(photoQaReturnRoute && method==="POST") {
    return extraWrite(req,path,actor,qaReturnPhotoEditSchema,(db,a,b)=>qaReturnPhotoEditVersion(db,a,idSchema.parse(photoQaReturnRoute[1]),b));
  }
  const photoFreezeRoute=path.match(/^\/staff\/evidence\/edits\/([a-f0-9-]{36})\/freeze$/i);
  if(photoFreezeRoute && method==="POST") {
    return extraWrite(req,path,actor,freezePhotoEditSchema,(db,a,b)=>freezePhotoEditVersion(db,a,idSchema.parse(photoFreezeRoute[1]),b));
  }

  // ---------- TASK-217 (Wave 53): Report Facts, Per-Locale Variants & Idempotent Render Jobs ----------
  const orderBizReportsRoute=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/business-reports$/i);
  if(orderBizReportsRoute && method==="GET") {
    return json(await transaction(db=>listOrderBusinessReports(db,actorRequired(actor),idSchema.parse(orderBizReportsRoute[1]))));
  }
  if(path==="/staff/reports/business/freeze" && method==="POST") {
    return extraWrite(req,path,actor,freezeReportFactsSchema,(db,a,b)=>freezeReportFacts(db,a,b),201);
  }
  const bizReportDetailRoute=path.match(/^\/staff\/reports\/business\/([a-f0-9-]{36})$/i);
  if(bizReportDetailRoute && method==="GET") {
    return json(await transaction(db=>getReportFactsOverview(db,actorRequired(actor),idSchema.parse(bizReportDetailRoute[1]))));
  }
  const bizReportSupplementRoute=path.match(/^\/staff\/reports\/business\/([a-f0-9-]{36})\/supplement-locale$/i);
  if(bizReportSupplementRoute && method==="POST") {
    return extraWrite(req,path,actor,supplementReportLocaleSchema,(db,a,b)=>requestSupplementalReportLocale(db,a,idSchema.parse(bizReportSupplementRoute[1]),b),201);
  }
  const variantTransRoute=path.match(/^\/staff\/reports\/variants\/([a-f0-9-]{36})\/translations$/i);
  if(variantTransRoute && method==="POST") {
    return extraWrite(req,path,actor,refreshVariantTranslationsSchema,(db,a,b)=>refreshVariantTranslations(db,a,idSchema.parse(variantTransRoute[1]),b));
  }
  const variantRenderJobRoute=path.match(/^\/staff\/reports\/variants\/([a-f0-9-]{36})\/render-jobs$/i);
  if(variantRenderJobRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=enqueueRenderJobSchema.parse(await input(req));
    const vid=idSchema.parse(variantRenderJobRoute[1]);
    const res=await transaction(db=>idempotent(db,a.id+":"+path,key,data,()=>enqueueReportRenderJob(db,a,vid,data))) as {replayed?:boolean};
    return json(res,res.replayed?200:201);
  }
  const variantQaRoute=path.match(/^\/staff\/reports\/variants\/([a-f0-9-]{36})\/qa-review$/i);
  if(variantQaRoute && method==="POST") {
    return extraWrite(req,path,actor,reviewVariantQaSchema,(db,a,b)=>reviewReportVariantQa(db,a,idSchema.parse(variantQaRoute[1]),b));
  }
  const variantPublishRoute=path.match(/^\/staff\/reports\/variants\/([a-f0-9-]{36})\/publish$/i);
  if(variantPublishRoute && method==="POST") {
    return extraWrite(req,path,actor,publishVariantSchema,(db,a,b)=>publishReportVariant(db,a,idSchema.parse(variantPublishRoute[1]),b));
  }
  const renderJobClaimRoute=path.match(/^\/staff\/reports\/render-jobs\/([a-f0-9-]{36})\/claim$/i);
  if(renderJobClaimRoute && method==="POST") {
    return extraWrite(req,path,actor,claimRenderJobSchema,(db,a,b)=>claimReportRenderJob(db,a,idSchema.parse(renderJobClaimRoute[1]),b));
  }
  const renderJobCompleteRoute=path.match(/^\/staff\/reports\/render-jobs\/([a-f0-9-]{36})\/complete$/i);
  if(renderJobCompleteRoute && method==="POST") {
    return extraWrite(req,path,actor,completeRenderJobSchema,(db,a,b)=>completeReportRenderJob(db,a,idSchema.parse(renderJobCompleteRoute[1]),b));
  }
  const renderJobFailRoute=path.match(/^\/staff\/reports\/render-jobs\/([a-f0-9-]{36})\/fail$/i);
  if(renderJobFailRoute && method==="POST") {
    return extraWrite(req,path,actor,failRenderJobSchema,(db,a,b)=>failReportRenderJob(db,a,idSchema.parse(renderJobFailRoute[1]),b));
  }

  // ---------- TASK-218 (Wave 54): Five Professional Report Templates & Same-Source Async Rendering ----------
  if(path==="/staff/admin/report-templates/seed" && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>seedDefaultReportTemplates(db,a),201);
  }
  if(path==="/staff/admin/report-templates" && method==="GET") {
    return json(await transaction(db=>listReportTemplates(db,actorRequired(actor),{
      template_kind:url.searchParams.get("template_kind"),
      status:url.searchParams.get("status"),
    })));
  }
  if(path==="/staff/admin/report-templates" && method==="POST") {
    return extraWrite(req,path,actor,createTemplateInputSchema,(db,a,b)=>createReportTemplate(db,a,b),201);
  }
  const reportTplDetail=path.match(/^\/staff\/admin\/report-templates\/([a-f0-9-]{36})$/i);
  if(reportTplDetail && method==="GET") {
    return json(await transaction(db=>getReportTemplateDetail(db,actorRequired(actor),idSchema.parse(reportTplDetail[1]))));
  }
  const reportTplDraftVer=path.match(/^\/staff\/admin\/report-templates\/([a-f0-9-]{36})\/versions$/i);
  if(reportTplDraftVer && method==="POST") {
    return extraWrite(req,path,actor,saveDraftVersionInputSchema,(db,a,b)=>saveReportTemplateDraftVersion(db,a,idSchema.parse(reportTplDraftVer[1]),b),201);
  }
  const reportTplRollback=path.match(/^\/staff\/admin\/report-templates\/([a-f0-9-]{36})\/rollback$/i);
  if(reportTplRollback && method==="POST") {
    return extraWrite(req,path,actor,z.object({target_version_id:idSchema}).strict(),(db,a,b)=>rollbackReportTemplateVersion(db,a,idSchema.parse(reportTplRollback[1]),b.target_version_id));
  }
  const reportTplVerSubmit=path.match(/^\/staff\/admin\/report-templates\/versions\/([a-f0-9-]{36})\/submit$/i);
  if(reportTplVerSubmit && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>submitReportTemplateVersion(db,a,idSchema.parse(reportTplVerSubmit[1])));
  }
  const reportTplVerPublish=path.match(/^\/staff\/admin\/report-templates\/versions\/([a-f0-9-]{36})\/publish$/i);
  if(reportTplVerPublish && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>publishReportTemplateVersion(db,a,idSchema.parse(reportTplVerPublish[1])));
  }
  const reportTplVerPreview=path.match(/^\/staff\/admin\/report-templates\/versions\/([a-f0-9-]{36})\/preview$/i);
  if(reportTplVerPreview && method==="POST") {
    csrf(req);
    const a=actorRequired(actor);
    const body=previewTemplateSchema.parse(await input(req));
    return json(await previewReportTemplateVersion(a,idSchema.parse(reportTplVerPreview[1]),body));
  }
  const renderJobExecRoute=path.match(/^\/staff\/reports\/render-jobs\/([a-f0-9-]{36})\/execute$/i);
  if(renderJobExecRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=z.object({worker_id:z.string().trim().min(2).max(120).optional()}).default({}).parse(await input(req));
    const jid=idSchema.parse(renderJobExecRoute[1]);
    return json(await runIdempotentExternal(a.id+":"+path,key,body,()=>executeReportRenderJobIsolated(jid,{actor:a,workerId:body.worker_id})));
  }
  if(path==="/staff/reports/render-artifacts" && method==="GET") {
    const vid=url.searchParams.get("variant_id");
    const brid=url.searchParams.get("business_report_id");
    return json(await transaction(db=>listReportRenderArtifacts(db,actorRequired(actor),{
      variant_id:vid?idSchema.parse(vid):null,
      business_report_id:brid?idSchema.parse(brid):null,
    })));
  }
  const renderArtifactDl=path.match(/^\/staff\/reports\/render-artifacts\/([a-f0-9-]{36})\/download$/i);
  if(renderArtifactDl && method==="GET") {
    const res=await readReportRenderArtifactContent(actorRequired(actor),idSchema.parse(renderArtifactDl[1]));
    return binary({data:res.data,mime:res.mime});
  }

  // ---------- TASK-219 (Wave 55): Independent QA Workbench & Atomic Multi-Locale Report Publish ----------
  const qaTarget=path.match(/^\/staff\/reports\/qa-target\/([a-f0-9-]{36})$/i);
  if(qaTarget&&method==="GET") {
    return json(await transaction(db=>resolveReportQaTarget(db,actorRequired(actor),idSchema.parse(qaTarget[1]))));
  }
  if(path==="/staff/reports/qa-queue" && method==="GET") {
    return json(await transaction(db=>listBusinessReportQaQueue(db,actorRequired(actor),{
      search:url.searchParams.get("search"),
      issue_category:url.searchParams.get("issue_category"),
      status:url.searchParams.get("status"),
    })));
  }
  if(path==="/staff/reports/business/one-click-submit" && method==="POST") {
    return extraWrite(req,path,actor,oneClickGenerateSchema,(db,a,b)=>oneClickGenerateBusinessReportForQa(db,a,b),201);
  }
  const qaWorkbenchRoute=path.match(/^\/staff\/reports\/business\/([a-f0-9-]{36})\/qa-workbench$/i);
  if(qaWorkbenchRoute && method==="GET") {
    return json(await transaction(db=>getBusinessReportQaWorkbench(db,actorRequired(actor),idSchema.parse(qaWorkbenchRoute[1]),{
      issue_category:url.searchParams.get("issue_category"),
    })));
  }
  const qaTargetedReturnRoute=path.match(/^\/staff\/reports\/variants\/([a-f0-9-]{36})\/qa-return$/i);
  if(qaTargetedReturnRoute && method==="POST") {
    return extraWrite(req,path,actor,targetedReturnSchema,(db,a,b)=>createReportQaTargetedReturn(db,a,idSchema.parse(qaTargetedReturnRoute[1]),b),201);
  }
  const qaReturnResolveRoute=path.match(/^\/staff\/reports\/qa-returns\/([a-f0-9-]{36})\/resolve$/i);
  if(qaReturnResolveRoute && method==="POST") {
    return extraWrite(req,path,actor,resolveQaReturnItemSchema,(db,a,b)=>resolveReportQaReturnItem(db,a,idSchema.parse(qaReturnResolveRoute[1]),b));
  }
  const qaReturnVerifyRoute=path.match(/^\/staff\/reports\/qa-returns\/([a-f0-9-]{36})\/verify$/i);
  if(qaReturnVerifyRoute && method==="POST") {
    return extraWrite(req,path,actor,verifyQaReturnItemSchema,(db,a,b)=>verifyReportQaReturnItem(db,a,idSchema.parse(qaReturnVerifyRoute[1]),b));
  }
  const bizReportPublishReleaseRoute=path.match(/^\/staff\/reports\/business\/([a-f0-9-]{36})\/publish-release$/i);
  if(bizReportPublishReleaseRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const body=publishBusinessReleaseSchema.parse(await input(req));
    const bid=idSchema.parse(bizReportPublishReleaseRoute[1]);
    return json(await runIdempotentExternal(a.id+":"+path,key,body,()=>publishBusinessReportReleaseIsolated(a,bid,body)));
  }

  // ---------- TASK-220 (Wave 56): Customer Report Center, Controlled Sharing, QR Verification & Bilingual Public Samples ----------
  if(path==="/me/business-reports" && method==="GET") {
    return json({items:await transaction(db=>listCustomerBusinessReports(db,actorRequired(actor)))});
  }
  const custBizReportRoute=path.match(/^\/me\/business-reports\/([a-f0-9-]{36})$/i);
  if(custBizReportRoute && method==="GET") {
    return json(await transaction(db=>getCustomerBusinessReportDetail(db,actorRequired(actor),idSchema.parse(custBizReportRoute[1]))));
  }
  const reportEvidence=path.match(/^\/me\/report-facts\/([a-f0-9-]{36})\/evidence\/([a-f0-9-]{36})$/i);
  if(reportEvidence && method==="GET") {
    const a=actorRequired(actor);
    const source=await readPublishedReportEvidence(a,idSchema.parse(reportEvidence[1]),idSchema.parse(reportEvidence[2]));
    const response=source.objectId ? await streamPrivateObjectResponse(a,source.objectId,req.headers.get("range"))
      : binary({data:source.local!,mime:source.mime});
    response.headers.set("Cache-Control","private, no-store");
    response.headers.set("X-Content-Type-Options","nosniff");
    return response;
  }
  const reportVideo=path.match(/^\/me\/business-reports\/([a-f0-9-]{36})\/videos\/([a-f0-9-]{36})$/i);
  if(reportVideo && method==="GET") {
    const a=actorRequired(actor);
    const objectId=await transaction(db=>getPublishedReportVideo(db,a,idSchema.parse(reportVideo[1]),idSchema.parse(reportVideo[2])));
    return streamPrivateObjectResponse(a,objectId,req.headers.get("range"));
  }
  const custBizReportCorrectionsRoute=path.match(/^\/me\/business-reports\/([a-f0-9-]{36})\/corrections$/i);
  if(custBizReportCorrectionsRoute && method==="GET") {
    return json(await transaction(db=>getCustomerReportCorrections(db,actorRequired(actor),idSchema.parse(custBizReportCorrectionsRoute[1]))));
  }
  if(path==="/staff/reports/corrections" && method==="GET") {
    return json(await transaction(db=>listReportCorrectionCases(db,actorRequired(actor),{
      business_report_id:url.searchParams.get("business_report_id")||undefined,
      status:url.searchParams.get("status")||undefined,
    })));
  }
  if(path==="/staff/reports/corrections" && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>openReportCorrectionCase(db,a,b),201);
  }
  const staffCorrectionDetailRoute=path.match(/^\/staff\/reports\/corrections\/([a-f0-9-]{36})$/i);
  if(staffCorrectionDetailRoute && method==="GET") {
    return json(await transaction(db=>getReportCorrectionCaseDetail(db,actorRequired(actor),idSchema.parse(staffCorrectionDetailRoute[1]))));
  }
  const staffCorrectionRevokeRoute=path.match(/^\/staff\/reports\/corrections\/([a-f0-9-]{36})\/revoke$/i);
  if(staffCorrectionRevokeRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>approveReportReleaseRevocation(db,a,hash(getCookie(req,"session")??""),idSchema.parse(staffCorrectionRevokeRoute[1]),b));
  }
  const staffCorrectionReinspectRoute=path.match(/^\/staff\/reports\/corrections\/([a-f0-9-]{36})\/reinspection\/start$/i);
  if(staffCorrectionReinspectRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>initiateReportReinspection(db,a,idSchema.parse(staffCorrectionReinspectRoute[1]),b));
  }
  const staffCorrectionBenchResolveRoute=path.match(/^\/staff\/reports\/corrections\/([a-f0-9-]{36})\/benchmarks\/([a-f0-9-]{36})\/resolve$/i);
  if(staffCorrectionBenchResolveRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>resolveCorrectionBenchmarkImpact(db,a,hash(getCookie(req,"session")??""),idSchema.parse(staffCorrectionBenchResolveRoute[1]),idSchema.parse(staffCorrectionBenchResolveRoute[2]),b));
  }
  const staffCorrectionCompleteRoute=path.match(/^\/staff\/reports\/corrections\/([a-f0-9-]{36})\/complete-revision$/i);
  if(staffCorrectionCompleteRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>completeReportCorrectionWithRevision(db,a,idSchema.parse(staffCorrectionCompleteRoute[1]),b));
  }
  const staffCorrectionLimitationRoute=path.match(/^\/staff\/reports\/corrections\/([a-f0-9-]{36})\/close-limitation$/i);
  if(staffCorrectionLimitationRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>closeCorrectionWithOutboundLimitation(db,a,idSchema.parse(staffCorrectionLimitationRoute[1]),b));
  }
  const custBizReportFileRoute=path.match(/^\/me\/business-reports\/([a-f0-9-]{36})\/file$/i);
  if(custBizReportFileRoute && method==="GET") {
    const res=await downloadCustomerBusinessReportArtifactIsolated(actorRequired(actor),idSchema.parse(custBizReportFileRoute[1]),{
      locale:url.searchParams.get("locale"),
      format:url.searchParams.get("format"),
      releaseId:url.searchParams.get("release_id")?idSchema.parse(url.searchParams.get("release_id")):null,
    });
    return new Response(new Uint8Array(res.bytes),{headers:{
      "content-type":res.content_type,
      "content-disposition":`inline; filename="${res.filename}"`,
      "cache-control":"private, no-store",
      "x-content-type-options":"nosniff",
      "x-report-sha256":res.sha256,
      ...(res.content_type.startsWith("text/html")?{"content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'"}:{}),
    }});
  }
  const custBizReportCsvRoute=path.match(/^\/me\/business-reports\/([a-f0-9-]{36})\/export\.csv$/i);
  if(custBizReportCsvRoute && method==="GET") {
    const res=await transaction(db=>exportCustomerBusinessReportCsv(db,actorRequired(actor),idSchema.parse(custBizReportCsvRoute[1]),{
      releaseId:url.searchParams.get("release_id")?idSchema.parse(url.searchParams.get("release_id")):null,
    }));
    return new Response(res.csv,{headers:{
      "content-type":"text/csv; charset=utf-8",
      "content-disposition":`attachment; filename="${res.filename}"`,
      "cache-control":"private, no-store",
      "x-content-type-options":"nosniff",
    }});
  }
  const custLocaleReqRoute=path.match(/^\/me\/business-reports\/([a-f0-9-]{36})\/locale-requests$/i);
  if(custLocaleReqRoute && method==="POST") {
    return extraWrite(req,path,actor,requestSupplementalLocaleSchema,(db,a,b)=>createCustomerReportLocaleRequest(db,a,idSchema.parse(custLocaleReqRoute[1]),b),201);
  }
  const custBizSharesRoute=path.match(/^\/me\/business-reports\/([a-f0-9-]{36})\/shares$/i);
  if(custBizSharesRoute && method==="GET") {
    return json({items:await transaction(db=>listBusinessReportShares(db,actorRequired(actor),idSchema.parse(custBizSharesRoute[1])))});
  }
  if(custBizSharesRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),bid=idSchema.parse(custBizSharesRoute[1]),body=await input(req);
    return json(await transaction(db=>createBusinessReportShare(db,a,bid,body,{scope:a.id+":"+path,key})),201);
  }
  const custBizShareRevokeRoute=path.match(/^\/me\/business-report-shares\/([a-f0-9-]{36})\/revoke$/i);
  if(custBizShareRevokeRoute && method==="POST") {
    return extraWrite(req,path,actor,revokeBusinessReportShareSchema,(db,a,b)=>revokeBusinessReportShare(db,a,idSchema.parse(custBizShareRevokeRoute[1]),b));
  }
  const pubBizShareFileRoute=path.match(/^\/public\/business-report-shares\/([A-Za-z0-9_-]{32,64})\/file$/);
  if(pubBizShareFileRoute && method==="GET") {
    const res=await downloadPublicBusinessReportShareFileIsolated(pubBizShareFileRoute[1],{
      locale:url.searchParams.get("locale"),
      format:url.searchParams.get("format"),
    });
    return privateShareResponse(new Response(new Uint8Array(res.bytes),{headers:{
      "content-type":res.content_type,
      "content-disposition":`inline; filename="${res.filename}"`,
      "x-content-type-options":"nosniff",
      "x-report-sha256":res.sha256,
      ...(res.content_type.startsWith("text/html")?{"content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'"}:{}),
    }}));
  }
  const pubBizShareRoute=path.match(/^\/public\/business-report-shares\/([A-Za-z0-9_-]{32,64})$/);
  if(pubBizShareRoute && method==="GET") {
    return privateJson(await readPublicBusinessReportShareIsolated(pubBizShareRoute[1]));
  }
  const pubVerifyRoute=path.match(/^\/public\/reports\/verify\/([^/]+)$/);
  if(pubVerifyRoute && (method==="GET" || method==="POST")) {
    const rawQuery=method==="POST"
      ? await input(req)
      : {
          pdf_sha256:url.searchParams.get("pdf_sha256")||undefined,
          locale:url.searchParams.get("locale")||undefined,
          channel:url.searchParams.get("channel")||"public_qr",
        };
    let reportCode:string;
    try { reportCode=decodeURIComponent(pubVerifyRoute[1]); }
    catch { throw new Problem("INVALID_REQUEST","Malformed report verification code.",400); }
    return privateJson(await transaction(db=>verifyPublicBusinessReport(db,{
      reportCode,
      rawQuery,
      ip:req.headers.get("x-forwarded-for")??req.headers.get("x-real-ip")??null,
      userAgent:req.headers.get("user-agent"),
    })));
  }
  const exampleRoot="/staff/admin/public-sample-reports";
  if (path===exampleRoot&&method==="GET") {
    return privateJson(await transaction(db=>listExampleDesk(db,actorRequired(actor))));
  }
  if (path===exampleRoot&&method==="POST") {
    return extraWrite(req,path,actor,prepareExample,prepareReportExample,201);
  }
  const exampleDecision=path.match(/^\/staff\/admin\/public-sample-reports\/([^/]+)\/(decision|retire-legacy)$/);
  if(exampleDecision&&method==="POST"){
    const id=idSchema.parse(exampleDecision[1]),sessionHash=hash(getCookie(req,"session"));
    return exampleDecision[2]==="retire-legacy"
      ?extraWrite(req,path,actor,legacyWithdrawal,(db,a,data)=>retireLegacyExample(db,a,id,data,sessionHash))
      :extraWrite(req,path,actor,exampleAction,(db,a,data)=>decideExample(db,a,id,data,sessionHash));
  }
  const examplePreview=path.match(/^\/staff\/admin\/public-sample-reports\/([^/]+)\/(zh-CN|en-US)\/(html|pdf)$/);
  if(examplePreview&&method==="GET"){
    const id=idSchema.parse(examplePreview[1]);
    const file=await transaction(db=>viewReportExample(db,actorRequired(actor),id,
      examplePreview[2]==="zh-CN"?"zh-CN":"en-US",examplePreview[3]==="pdf"?"pdf":"html"));
    return privateShareResponse(new Response(new Uint8Array(file.bytes),{headers:{
      "content-type":file.content_type,"x-report-sha256":file.sha256,"x-content-type-options":"nosniff",
      "content-disposition":`inline; filename="PREVIEW-${file.filename}"`,
      "content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'",
    }}));
  }
  if(path==="/public/sample-reports" && method==="GET") {
    const items=await transaction(async db=>[...await listPublicSampleReports(db),...await listReleasedExamples(db)]);
    return json({
      is_test_samples:items.every(i=>i.is_test_sample),
      disclaimer_en:"Examples are labeled by source and are for demonstration only, not customer reports.",
      disclaimer_zh:"示例按来源明确标识，仅供演示，不是客户报告。",
      items,
    });
  }
  const pubSampleFileRoute=path.match(/^\/public\/sample-reports\/([^/]+)\/file$/);
  if(pubSampleFileRoute && method==="GET") {
    let sampleCode:string;
    try { sampleCode=decodeURIComponent(pubSampleFileRoute[1]); }
    catch { throw new Problem("INVALID_REQUEST","Malformed public sample code.",400); }
    const managed=sampleCode.match(/^(SAMPLE-DEMO-[A-Z0-9]{12})-(EN|ZH)$/);
    const format=url.searchParams.get("format")??"pdf";
    if(managed)guard(["html","pdf"].includes(format),"INVALID_REQUEST","Expected html or pdf.",422);
    const res=managed?await transaction(db=>viewReportExample(db,null,managed[1],
      managed[2]==="ZH"?"zh-CN":"en-US",format==="pdf"?"pdf":"html"))
      :await downloadPublicSampleReportFileIsolated(sampleCode,format);
    return new Response(new Uint8Array(res.bytes),{headers:{
      "content-type":res.content_type,
      "content-disposition":`inline; filename="${res.filename}"`,
      "cache-control":"private, no-store, max-age=0, must-revalidate",
      "referrer-policy":"no-referrer","x-robots-tag":"noindex, nofollow",
      "x-content-type-options":"nosniff",
      "x-report-sha256":res.sha256,
      ...(res.content_type.startsWith("text/html")?{"content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'"}:{}),
    }});
  }
  if(path==="/staff/admin/public-sample-reports/seed" && method==="POST") {
    guard(process.env.NODE_ENV==="test"&&isDemo(),"FORBIDDEN","Only available in the isolated test harness.",403);
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    return json(await runIdempotentExternal(a.id+":"+path,key,{seed:true},()=>seedAndRenderPublicSampleReportsIsolated(a)),201);
  }

  // ---------- TASK-227 (Wave 57): Ordinary Storage Policies, Custody Clocks & Automated Accruals ----------
  if(path==="/public/storage-policy" && method==="GET") {
    return json(await transaction(db=>getPublicStoragePolicySummary(db)));
  }
  const orderStorageRoute=path.match(/^\/orders\/([^/]+)\/storage$/i);
  if(orderStorageRoute && method==="GET") {
    return json(await transaction(db=>getOrderStorageSummaryForCustomer(db,actorRequired(actor),orderStorageRoute[1])));
  }
  if(path==="/staff/admin/storage-policy" && method==="GET") {
    return json(await transaction(db=>listStoragePolicies(db,actorRequired(actor))));
  }
  if(path==="/staff/admin/storage-policy/seed" && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>seedDefaultStoragePolicyDraft(db,a),201);
  }
  if(path==="/staff/admin/storage-policy" && method==="POST") {
    return extraWrite(req,path,actor,saveStoragePolicyDraftSchema,(db,a,b)=>saveStoragePolicyDraft(db,a,b),201);
  }
  const storagePolicySubmitRoute=path.match(/^\/staff\/admin\/storage-policy\/versions\/([a-f0-9-]{36})\/submit$/i);
  if(storagePolicySubmitRoute && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>submitStoragePolicyVersion(db,a,idSchema.parse(storagePolicySubmitRoute[1])));
  }
  const storagePolicyPublishRoute=path.match(/^\/staff\/admin\/storage-policy\/versions\/([a-f0-9-]{36})\/publish$/i);
  if(storagePolicyPublishRoute && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>publishStoragePolicyVersion(db,a,idSchema.parse(storagePolicyPublishRoute[1]),hash(getCookie(req,"session")??"")));
  }
  if(path==="/staff/storage/clocks" && method==="GET") {
    return json(await transaction(db=>listStaffStorageClocks(db,actorRequired(actor),{
      status:url.searchParams.get("status"),
      orgId:url.searchParams.get("org_id")?idSchema.parse(url.searchParams.get("org_id")):null,
    })));
  }
  const itemWaitingClockRoute=path.match(/^\/staff\/warehouse\/items\/([a-f0-9-]{36})\/waiting-clock$/i);
  if(itemWaitingClockRoute && method==="POST") {
    return extraWrite(req,path,actor,startWaitingClockSchema,(db,a,b)=>startCustomerWaitingClock(db,a,idSchema.parse(itemWaitingClockRoute[1]),b),201);
  }
  const clockTransitionRoute=path.match(/^\/staff\/storage\/clocks\/([a-f0-9-]{36})\/transition$/i);
  if(clockTransitionRoute && method==="POST") {
    return extraWrite(req,path,actor,transitionClockSchema,(db,a,b)=>transitionStorageClockState(db,a,idSchema.parse(clockTransitionRoute[1]),b));
  }
  const clockSegmentRoute=path.match(/^\/staff\/storage\/clocks\/([a-f0-9-]{36})\/segment$/i);
  if(clockSegmentRoute && method==="POST") {
    return extraWrite(req,path,actor,changeBillingSegmentSchema,(db,a,b)=>changeStorageBillingSegment(db,a,idSchema.parse(clockSegmentRoute[1]),b));
  }
  const clockWaiveRoute=path.match(/^\/staff\/storage\/clocks\/([a-f0-9-]{36})\/waive$/i);
  if(clockWaiveRoute && method==="POST") {
    return extraWrite(req,path,actor,waiveStorageFeeSchema,(db,a,b)=>applyStorageFeeWaiverOrReversal(db,a,idSchema.parse(clockWaiveRoute[1]),b,hash(getCookie(req,"session")??"")));
  }
  if(path==="/staff/storage/run-accrual-cycle" && method==="POST") {
    return extraWrite(
      req,
      path,
      actor,
      z.object({ as_of: z.string().datetime().optional(), clock_ids: z.array(idSchema).max(50).optional() }).default({}),
      async (db, a, b) => {
        const { requireStaffPermission } = await import("./rbac-admin");
        await requireStaffPermission(db, a, "storage.clock_manage");
        if (b.as_of) {
          guard(
            isDemo() || process.env.NODE_ENV === "test",
            "FORBIDDEN",
            "Custom as_of accrual timestamp override is restricted to demo/test environments.",
            403,
          );
        }
        return runStorageAccrualAndReminderCycle(db, {
          asOf: b.as_of ? new Date(b.as_of) : undefined,
          clockIds: b.clock_ids,
        });
      },
    );
  }

  // ---------- TASK-229 (Wave 58): Unified Receivables, Secondary Billing & Original-Merchant Reconciliation ----------
  if(path==="/me/billing/unified" && method==="GET") {
    return json(await transaction(db=>getCustomerUnifiedBillingOverview(db,actorRequired(actor))));
  }
  if(path==="/me/billing/statements" && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createSecondaryBillingStatement(db,a,b),201);
  }
  const billStmtCheckoutRoute=path.match(/^\/me\/billing\/statements\/([a-f0-9-]{36})\/checkout$/i);
  if(billStmtCheckoutRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key"));
    const statementId=idSchema.parse(billStmtCheckoutRoute[1]), data=statementCheckoutSchema.parse(await input(req));
    const {intent,checkout_url}=await runSecondaryCheckout((db,expectedIntentId)=>
      initiateSecondaryStatementCheckout(db,a,statementId,data,key,{expectedIntentId}));
    // Never expose encrypted requests, leases, link IDs or other processor internals.
    const {id,statement_id,state,provider,provider_ref,manual_state,currency,amount_cents,checkout_expires_at}=intent;
    return privateJson({intent:{id,statement_id,state,provider,provider_ref,manual_state,currency,amount_cents,checkout_expires_at},checkout_url});
  }
  const billIntentDemoPayRoute=path.match(/^\/me\/billing\/intents\/([a-f0-9-]{36})\/demo-pay$/i);
  if(billIntentDemoPayRoute && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>demoConfirmSecondaryStatementPayment(db,a,idSchema.parse(billIntentDemoPayRoute[1])));
  }
  const billStmtReceiptRoute=path.match(/^\/me\/billing\/statements\/([a-f0-9-]{36})\/receipt$/i);
  if(billStmtReceiptRoute && method==="GET") {
    return json(await transaction(db=>getSecondaryStatementReceiptForCustomer(db,actorRequired(actor),idSchema.parse(billStmtReceiptRoute[1]))));
  }
  if(path==="/staff/billing/obligations" && method==="GET") {
    const orgId=url.searchParams.get("org_id");
    return json(await transaction(db=>listStaffObligationsAndStatements(db,actorRequired(actor),orgId?idSchema.parse(orgId):null)));
  }
  if(path==="/staff/billing/obligations" && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createReceivableObligation(db,a,b),201);
  }
  const matClockRoute=path.match(/^\/staff\/billing\/clocks\/([a-f0-9-]{36})\/materialize-storage$/i);
  if(matClockRoute && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).default({}),(db,a)=>materializeStorageObligationsForClock(db,a,idSchema.parse(matClockRoute[1])),201);
  }
  const obFreeAuthRoute=path.match(/^\/staff\/billing\/obligations\/([a-f0-9-]{36})\/free-authorization$/i);
  if(obFreeAuthRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>grantReceivableFreeAuthorization(db,a,idSchema.parse(obFreeAuthRoute[1]),b,hash(getCookie(req,"session")??"")));
  }
  if(path==="/staff/billing/statements" && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createSecondaryBillingStatement(db,a,b),201);
  }
  const staffStmtCancelRoute=path.match(/^\/staff\/billing\/statements\/([a-f0-9-]{36})\/cancel$/i);
  if(staffStmtCancelRoute && method==="POST") {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(400),state:z.enum(["cancelled","expired"]).default("cancelled")}),(db,a,b)=>cancelOrExpireSecondaryStatement(db,a,idSchema.parse(staffStmtCancelRoute[1]),b.reason,b.state));
  }
  const billIntentPaypal=path.match(/^\/staff\/billing\/intents\/([a-f0-9-]{36})\/paypal-(record|verify)$/i);
  if(billIntentPaypal && method==="POST") {
    csrf(req);
    const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key"));
    const id=idSchema.parse(billIntentPaypal[1]), record=billIntentPaypal[2].toLowerCase()==="record";
    const data=(record ? recordPaypalReceiptSchema : verifyPaypalReceiptSchema).parse(await input(req));
    const sessionHash=hash(getCookie(req,"session")??""), scope=a.id+":"+path;
    return privateJson(await transaction(async db=>{
      // Check the current session *after* any competing replay, even on cache hits.
      await lock(db,scope+":"+key);
      const {requireStaffPermission}=await import("./rbac-admin");
      await requireStaffPermission(db,a,record?"finance.manual_receipt_record":"finance.manual_receipt_verify");
      await requireStaffMfa(db,a,sessionHash,15,"statement");
      return idempotent<unknown>(db,scope,key,data,()=>record
        ? recordSecondaryPaypalManualReceipt(db,a,id,data,sessionHash)
        : verifySecondaryPaypalManualPayment(db,a,id,data,sessionHash));
    }));
  }
  if(path==="/staff/billing/refunds" && method==="GET") {
    const manualPage=z.coerce.number().int().min(1).max(1_000_000).parse(url.searchParams.get("manual_page")??1);
    return privateJson(await transaction(db=>listStaffSecondaryRefundsAndDisputes(db,actorRequired(actor),manualPage)));
  }
  const billIntentRefundReqRoute=path.match(/^\/staff\/billing\/intents\/([a-f0-9-]{36})\/refunds$/i);
  if(billIntentRefundReqRoute && method==="POST") {
    return extraWrite(req,path,actor,requestBillingRefundSchema,(db,a,b)=>requestSecondaryBillingRefund(db,a,idSchema.parse(billIntentRefundReqRoute[1]),b),201);
  }
  const billRefundDecisionRoute=path.match(/^\/staff\/billing\/refunds\/([a-f0-9-]{36})\/decision$/i);
  if(billRefundDecisionRoute && method==="POST") {
    return extraWrite(req,path,actor,decideBillingRefundSchema,(db,a,b)=>approveOrRejectSecondaryBillingRefund(db,a,idSchema.parse(billRefundDecisionRoute[1]),b,hash(getCookie(req,"session")??"")));
  }
  const billIntentDisputeRoute=path.match(/^\/staff\/billing\/intents\/([a-f0-9-]{36})\/disputes$/i);
  if(billIntentDisputeRoute && method==="POST") {
    return extraWrite(req,path,actor,openDisputeSchema,(db,a,b)=>openOrUpdateSecondaryBillingDispute(db,a,idSchema.parse(billIntentDisputeRoute[1]),b),201);
  }
  const billDisputeResolveRoute=path.match(/^\/staff\/billing\/disputes\/([a-f0-9-]{36})\/resolve$/i);
  if(billDisputeResolveRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key"));
    const id=idSchema.parse(billDisputeResolveRoute[1]),sessionHash=hash(getCookie(req,"session")??"");
    const data=resolveDisputeSchema.parse(await input(req));
    return privateJson(await transaction(db=>disputeDecisionOnce(db,a,sessionHash,a.id+":"+path,key,data,id,true,
      ()=>resolveSecondaryBillingDispute(db,a,id,data,sessionHash))));
  }
  if(path==="/staff/billing/reconciliation" && method==="GET") {
    return json(await transaction(db=>getUnifiedFinanceReconciliation(db,actorRequired(actor))));
  }
  if(path==="/staff/billing/costs" && method==="POST") {
    return extraWrite(req,path,actor,costLedgerEntrySchema,(db,a,b)=>recordCarrierOrPackingCostEntry(db,a,b),201);
  }
  if(path==="/staff/billing/costs/import" && method==="POST") {
    return extraWrite(req,path,actor,z.object({rows:z.array(z.unknown()).min(1).max(200)}),(db,a,b)=>importCarrierCostBatch(db,a,b.rows),201);
  }
  if(path==="/staff/billing/adjustments" && method==="POST") {
    return extraWrite(req,path,actor,manualAdjustmentSchema,(db,a,b)=>recordFinanceManualAdjustment(db,a,b,hash(getCookie(req,"session")??"")),201);
  }

  // PKG-9 Wave 61 (TASK-224 · E539–E543 · PAGE-H21/C10/C11/C21/C30/M05)
  const whChannelsRoute=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/dispatch-channels$/i);
  if(whChannelsRoute && method==="GET") {
    return json(await transaction(db=>getWarehouseDispatchChannelPolicy(db,actorRequired(actor),idSchema.parse(whChannelsRoute[1]))));
  }
  if(whChannelsRoute && (method==="PUT"||method==="POST")) {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>updateWarehouseDispatchChannelPolicy(db,a,hash(getCookie(req,"session")??""),idSchema.parse(whChannelsRoute[1]),b));
  }
  if(path==="/staff/packing/carton-templates" && method==="GET") {
    const whId=url.searchParams.get("warehouse_id");
    return json(await transaction(db=>listCartonTemplates(db,actorRequired(actor),whId?idSchema.parse(whId):null)));
  }
  if(path==="/staff/packing/carton-templates" && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createCartonTemplate(db,a,b),201);
  }
  if(path.endsWith("/pickup-evidence") || path.startsWith("/me/dispatch/") || path==="/me/outbound-shipments" || path==="/staff/dispatch/pre-report-exit") {
    const response=await handleDispatchRequest(req,path,actor);
    if(response)return response;
  }
  if(path==="/staff/packing/jobs" && method==="GET") {
    return privateJson(await transaction(db=>listStaffPickPackJobs(db,actorRequired(actor),{
      reference:url.searchParams.get("reference")||undefined,
      status:url.searchParams.get("status")||undefined,
      warehouse_id:url.searchParams.get("warehouse_id")||undefined,
    })));
  }
  const packJobDetailRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})$/i);
  if(packJobDetailRoute && method==="GET") {
    return json(await transaction(db=>getPickPackJobDetail(db,actorRequired(actor),idSchema.parse(packJobDetailRoute[1]))));
  }
  const packPickScanRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/pick-scan$/i);
  if(packPickScanRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor),data=await input(req);
    return json(await recordPickScanIsolated(a,idSchema.parse(packPickScanRoute[1]),data));
  }
  const packPrepaidVerifyRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/verify-prepaid-label$/i);
  if(packPrepaidVerifyRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>verifyPrepaidSellerLabel(db,a,idSchema.parse(packPrepaidVerifyRoute[1]),b));
  }
  const packCartonsRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/cartons$/i);
  if(packCartonsRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>upsertPackCarton(db,a,idSchema.parse(packCartonsRoute[1]),b),201);
  }
  const packCartonSealRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/cartons\/([a-f0-9-]{36})\/seal$/i);
  if(packCartonSealRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>sealPackCarton(db,a,idSchema.parse(packCartonSealRoute[1]),idSchema.parse(packCartonSealRoute[2]),b));
  }
  const packFormalQuoteRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/formal-quote$/i);
  if(packFormalQuoteRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>issueActualPackFormalQuote(db,a,idSchema.parse(packFormalQuoteRoute[1]),b),201);
  }
  const packReopenRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/reopen-repack$/i);
  if(packReopenRoute && method==="POST") {
    const id=idSchema.parse(packReopenRoute[1]);
    return exitStaffWrite(req,path,actor,{operation:"repack",id},(db,a,b)=>reopenPackForRepackOrAddressChange(db,a,id,b));
  }
  const packReleaseEligRoute=path.match(/^\/staff\/(?:packing\/jobs|outbound\/pick-pack-jobs)\/([a-f0-9-]{36})\/release-eligibility$/i);
  if(packReleaseEligRoute && method==="GET") {
    return json(await transaction(db=>getOutboundJobReleaseEligibility(db,actorRequired(actor),idSchema.parse(packReleaseEligRoute[1]))));
  }
  const packVerifyReleaseRoute=path.match(/^\/staff\/(?:packing\/jobs|outbound\/pick-pack-jobs)\/([a-f0-9-]{36})\/verify-release$/i);
  if(packVerifyReleaseRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor);
    return json(await assertOutboundJobReadyForHandoverIsolated(a,idSchema.parse(packVerifyReleaseRoute[1])));
  }

  // PKG-9 Wave 66 (TASK-225 · E563–E568) Manual CaiNiao Dispatch, Per-Carton Scan Handover, Costs & Returns
  const shippingCopyRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/copy-shipping-field$/i);
  if(method==="POST" && shippingCopyRoute) {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
    const data=shippingCopyFieldSchema.parse(await input(req));
    return privateJson(await transaction(db=>copyShippingField(db,a,idSchema.parse(shippingCopyRoute[1]),data,key)));
  }
  const packCaiNiaoSheetRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/cainiao-sheet$/i);
  if(packCaiNiaoSheetRoute && method==="GET") {
    return privateJson(await transaction(db=>getManualCaiNiaoDispatchSheet(db,actorRequired(actor),idSchema.parse(packCaiNiaoSheetRoute[1]))));
  }
  const packCartonWaybillRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/cartons\/([a-f0-9-]{36})\/waybill$/i);
  if(packCartonWaybillRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=z.unknown().parse(await input(req));
    return json(await runIdempotentExternal(a.id+":"+path,key,data,()=>registerManualCartonWaybillIsolated(a,idSchema.parse(packCartonWaybillRoute[1]),idSchema.parse(packCartonWaybillRoute[2]),data)));
  }
  const packCartonCancelBookingRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/cartons\/([a-f0-9-]{36})\/cancel-booking$/i);
  if(packCartonCancelBookingRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>cancelExternalCartonBooking(db,a,idSchema.parse(packCartonCancelBookingRoute[1]),idSchema.parse(packCartonCancelBookingRoute[2]),b));
  }
  const packCartonHandoverRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/cartons\/([a-f0-9-]{36})\/handover$/i);
  if(packCartonHandoverRoute && method==="POST") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=z.unknown().parse(await input(req));
    return json(await handoverCartonByScanWithReceipt(a,idSchema.parse(packCartonHandoverRoute[1]),
      idSchema.parse(packCartonHandoverRoute[2]),data,{scope:a.id+":"+path,key,sessionHash:hash(getCookie(req,"session"))}));
  }
  const packCartonCostRoute=path.match(/^\/staff\/packing\/jobs\/([a-f0-9-]{36})\/cartons\/([a-f0-9-]{36})\/actual-cost$/i);
  if(packCartonCostRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>recordCartonActualShippingCost(db,a,idSchema.parse(packCartonCostRoute[1]),idSchema.parse(packCartonCostRoute[2]),b),201);
  }
  if(path==="/staff/outbound/waybills/batch-import" && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>previewAndImportBatchWaybills(db,a,b));
  }
  if(path==="/staff/outbound/carriers/suggest" && method==="POST") {
    csrf(req);
    const a=actorRequired(actor);
    const data=z.unknown().parse(await input(req));
    return json(await transaction(db=>suggestCarrierFromWaybill(db,a,data)));
  }
  const staffShipmentCorrectWaybillRoute=path.match(/^\/staff\/shipments\/([a-f0-9-]{36})\/correct-waybill$/i);
  if(staffShipmentCorrectWaybillRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>correctOutboundShipmentWaybill(db,a,idSchema.parse(staffShipmentCorrectWaybillRoute[1]),b,hash(getCookie(req,"session")??"")));
  }
  const staffShipmentReturnReceivedRoute=path.match(/^\/staff\/shipments\/([a-f0-9-]{36})\/return-received$/i);
  if(staffShipmentReturnReceivedRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>receiveRejectedShipmentReturn(db,a,idSchema.parse(staffShipmentReturnReceivedRoute[1]),b));
  }

  // PKG-10 Wave 67 (TASK-226 · E569–E573) Six-Dimension Order Closure, Reopen Events, Scope Decline & Consumables
  const orderClosureSummaryRoute=path.match(/^\/orders\/([a-f0-9-]{36})\/closure-summary$/i);
  if(orderClosureSummaryRoute && method==="GET") {
    return json(await transaction(db=>getOrderClosurePrecheck(db,actorRequired(actor),idSchema.parse(orderClosureSummaryRoute[1]))));
  }
  const staffOrderClosurePrecheckRoute=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/closure-precheck$/i);
  if(staffOrderClosurePrecheckRoute && method==="GET") {
    return json(await transaction(db=>getOrderClosurePrecheck(db,actorRequired(actor),idSchema.parse(staffOrderClosurePrecheckRoute[1]),{staffOnly:true})));
  }
  const declineScopeRoute=path.match(/^\/orders\/([a-f0-9-]{36})\/decline-scope-revision$/i);
  if(declineScopeRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>declineScopeRevisionWithExit(db,a,idSchema.parse(declineScopeRoute[1]),b));
  }
  const staffDeclineScopeRoute=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/decline-scope-revision$/i);
  if(staffDeclineScopeRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>declineScopeRevisionWithExit(db,a,idSchema.parse(staffDeclineScopeRoute[1]),b));
  }
  const customerPostClosureEventRoute=path.match(/^\/orders\/([a-f0-9-]{36})\/post-closure-events$/i);
  if(customerPostClosureEventRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>openOrderPostClosureEvent(db,a,idSchema.parse(customerPostClosureEventRoute[1]),b),201);
  }
  const staffPostClosureEventRoute=path.match(/^\/staff\/orders\/([a-f0-9-]{36})\/post-closure-events$/i);
  if(staffPostClosureEventRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>openOrderPostClosureEvent(db,a,idSchema.parse(staffPostClosureEventRoute[1]),b),201);
  }
  const resolvePostClosureEventRoute=path.match(/^\/staff\/order-post-closure-events\/([a-f0-9-]{36})\/resolve$/i);
  if(resolvePostClosureEventRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>resolveOrderPostClosureEvent(db,a,idSchema.parse(resolvePostClosureEventRoute[1]),b));
  }
  if(path==="/staff/admin/order-closure-policy") {
    if(method==="GET") return json(await transaction(db=>getOrderClosurePolicy(db,actorRequired(actor))));
    if(method==="PUT") return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>updateOrderClosurePolicy(db,a,b,hash(getCookie(req,"session")??"")));
  }
  const consumeConsumableRoute=path.match(/^\/staff\/warehouse-consumables\/([a-f0-9-]{36})\/consume$/i);
  if(consumeConsumableRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>consumeOrSubstituteConsumable(db,a,idSchema.parse(consumeConsumableRoute[1]),b));
  }
  const warehouseShiftHandoffRoute=path.match(/^\/staff\/warehouses\/([a-f0-9-]{36})\/shift-handoff$/i);
  if(warehouseShiftHandoffRoute && method==="GET") {
    return json(await transaction(db=>getWarehouseShiftHandoffSummary(db,actorRequired(actor),idSchema.parse(warehouseShiftHandoffRoute[1]))));
  }

  // PKG-9 Wave 59 (TASK-230 · E544–E546 · PAGE-C27) Signed No-Login Payment Links & Stop-Reminders
  const xffParts = req.headers.get("x-forwarded-for")?.split(",").map((s)=>s.trim()).filter(Boolean) ?? [];
  const trustedClientIp = req.headers.get("cf-connecting-ip")?.trim() || req.headers.get("x-real-ip")?.trim() || (xffParts.length ? xffParts[xffParts.length - 1]! : "");
  const clientIdentityKey = trustedClientIp || getCookie(req,"qcw_browser") || `ua:${req.headers.get("user-agent") ?? ""}:${req.headers.get("accept-language") ?? ""}`;
  const publicPayClientHash = hash("paylink-client:" + clientIdentityKey);
  const publicPayMatch = path.match(/^\/public\/pay\/([^/]+)(\/checkout)?$/);
  if(publicPayMatch) {
    const payToken = publicPayMatch[1];
    if(method==="GET" && !publicPayMatch[2]) {
      return privateJson(await handlePublicPaymentLinkSummary(payToken,publicPayClientHash));
    }
    if(method==="POST" && publicPayMatch[2]==="/checkout") {
      csrf(req,"origin_only");
      const key = idSchema.parse(req.headers.get("idempotency-key"));
      const data = publicCheckoutSchema.parse(await input(req));
      return privateJson(await handlePublicPaymentLinkCheckout(payToken,data,key,publicPayClientHash),200);
    }
  }
  const meStmtPayLinksRoute = path.match(/^\/me\/billing\/statements\/([a-f0-9-]{36})\/payment-links$/i);
  if(meStmtPayLinksRoute) {
    const stmtId = idSchema.parse(meStmtPayLinksRoute[1]);
    if(method==="GET") {
      return privateJson(await transaction(db=>listStatementPaymentLinks(db,actorRequired(actor),stmtId)));
    }
    if(method==="POST") {
      csrf(req);
      const a = actorRequired(actor);
      idSchema.parse(req.headers.get("idempotency-key"));
      const data = issuePaymentLinkSchema.parse(await input(req));
      return privateJson(await transaction(db=>issueSignedPaymentLink(db,a,stmtId,data)),201);
    }
  }
  const meRevokePayLinkRoute = path.match(/^\/me\/billing\/payment-links\/([a-f0-9-]{36})\/revoke$/i);
  if(meRevokePayLinkRoute && method==="POST") {
    return extraWrite(req,path,actor,revokePaymentLinkSchema,(db,a,b)=>revokeSignedPaymentLink(db,a,idSchema.parse(meRevokePayLinkRoute[1]),b));
  }
  const staffStmtPayLinksRoute = path.match(/^\/staff\/billing\/statements\/([a-f0-9-]{36})\/payment-links$/i);
  if(staffStmtPayLinksRoute && method==="POST") {
    csrf(req);
    const a = actorRequired(actor);
    idSchema.parse(req.headers.get("idempotency-key"));
    const data = issuePaymentLinkSchema.parse(await input(req));
    return privateJson(await transaction(db=>issueSignedPaymentLink(db,a,idSchema.parse(staffStmtPayLinksRoute[1]),data)),201);
  }
  const staffRevokePayLinkRoute = path.match(/^\/staff\/billing\/payment-links\/([a-f0-9-]{36})\/revoke$/i);
  if(staffRevokePayLinkRoute && method==="POST") {
    return extraWrite(req,path,actor,revokePaymentLinkSchema,(db,a,b)=>revokeSignedPaymentLink(db,a,idSchema.parse(staffRevokePayLinkRoute[1]),b));
  }
  const staffStmtRemindersRoute = path.match(/^\/staff\/billing\/statements\/([a-f0-9-]{36})\/reminders\/schedule$/i);
  if(staffStmtRemindersRoute && method==="POST") {
    return extraWrite(req,path,actor,scheduleReminderSchema,(db,a,b)=>scheduleBillingPaymentReminders(db,a,idSchema.parse(staffStmtRemindersRoute[1]),b),201);
  }
  if(path==="/staff/billing/reminders/run" && method==="POST") {
    return extraWrite(req,path,actor,z.object({as_of:z.string().datetime().optional()}),(db,a,b)=>
      runStaffBillingReminderDispatch(db,a,b.as_of));
  }

  return handlePostWave70Routes(req,path,url,actor);
}

async function handlePostWave70Routes(req:Request,path:string,url:URL,actor:Actor|null):Promise<Response|null> {
  return (await handleWave70PrivacyRoutes(req,path,url,actor))
    ?? (await handleWave71ReconciliationRoutes(req,path,url,actor))
    ?? (await handleWave74BackupRoutes(req,path,url,actor))
    ?? (await handleWave75MonitoringRoutes(req,path,url,actor))
    ?? (await handleWave76MobileWorkbenchRoutes(req,path,url,actor))
    ?? (await handleWave78LaborVerificationRoutes(req,path,url,actor))
    ?? (await handleWave79ExceptionProfitRoutes(req,path,url,actor))
    ?? (await handleWave81CommercialApprovalRoutes(req,path,url,actor))
    ?? (await handleCategoryLabelRoutes(req,path,actor))
    ?? handleWave72ConfigRoutes(req,path,url,actor);
}

async function handleCategoryLabelRoutes(req:Request,path:string,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/staff/admin/category-localizations")
    return json(await transaction(db=>listCategoryLabels(db,actorRequired(actor))));
  if(method==="POST" && path==="/staff/admin/category-localizations")
    return extraWrite(req,path,actor,saveCategoryLabelSchema,saveCategoryLabel);
  const categoryLabelAction=path.match(/^\/staff\/admin\/category-localizations\/([a-f0-9-]{36})\/(publish|withdraw)$/i);
  if(method==="POST" && categoryLabelAction) {
    const draftId=idSchema.parse(categoryLabelAction[1]);
    if(categoryLabelAction[2].toLowerCase()==="publish")
      return extraWrite(req,path,actor,publishCategoryLabelSchema,(db,a,b)=>publishCategoryLabel(db,a,draftId,b.translation_id));
    return extraWrite(req,path,actor,z.object({}).strict(),(db,a)=>withdrawCategoryLabel(db,a,draftId));
  }
  return null;
}

async function handleWirelessCaptureRoutes(req:Request,path:string,url:URL,actor:Actor|null,staffSessionHash:string):Promise<Response|null> {
  const method=req.method;
  // Wave 50 Three-Channel Wireless Capture Protocol & Native Capture Release Governance (TASK-189)
  if(method==="GET" && path==="/staff/capture/channels/overview") {
    const wh=url.searchParams.get("warehouse_id");
    return json(await transaction(db=>getWirelessCaptureChannelOverview(db,actorRequired(actor),wh?idSchema.parse(wh):undefined)));
  }
  if(method==="POST" && path==="/staff/capture/pairing-challenges") {
    return staffControlWrite(req,path,actor,issuePairingChallengeSchema,(db,a,b)=>issueCapturePairingChallenge(db,a,b),201);
  }
  if(method==="POST" && path==="/staff/capture/pairing-challenges/claim") {
    return staffControlWrite(req,path,actor,claimPairingChallengeSchema,(db,a,b)=>claimCapturePairingChallenge(db,a,b));
  }
  const capPairStatus=path.match(/^\/staff\/capture\/pairing-challenges\/([a-f0-9-]{36})$/i);
  if(method==="GET" && capPairStatus) {
    return json(await transaction(db=>getCapturePairingChallengeStatus(db,actorRequired(actor),idSchema.parse(capPairStatus[1]))));
  }
  const capPairConfirm=path.match(/^\/staff\/capture\/pairing-challenges\/([a-f0-9-]{36})\/confirm$/i);
  if(method==="POST" && capPairConfirm) {
    return staffControlWrite(req,path,actor,confirmPairingChallengeSchema,(db,a,b)=>confirmCapturePairingChallenge(db,a,idSchema.parse(capPairConfirm[1]),b));
  }
  const capUnpair=path.match(/^\/staff\/capture\/pairings\/([a-f0-9-]{36})\/unpair$/i);
  if(method==="POST" && capUnpair) {
    return staffControlWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(300)}),(db,a,b)=>unpairCaptureDevice(db,a,idSchema.parse(capUnpair[1]),b.reason));
  }
  if(method==="POST" && path==="/staff/capture/sessions/reconnect") {
    return staffControlWrite(req,path,actor,reconnectCaptureSessionSchema,(db,a,b)=>reconnectCaptureSession(db,a,b));
  }
  if(method==="GET" && path==="/staff/capture/browser-session") {
    const challengeId = url.searchParams.get("challenge_id");
    return json(await transaction(db=>getBrowserCaptureSession(db,actorRequired(actor),
      idSchema.parse(url.searchParams.get("device_id")),challengeId ? idSchema.parse(challengeId) : undefined,url.searchParams.get("with_meta") === "1")));
  }
  if(method==="GET" && path==="/staff/capture/browser-devices") {
    return json(await transaction(db=>listBrowserCaptureDevices(db,actorRequired(actor))));
  }
  const capSessionEvents=path.match(/^\/staff\/capture\/sessions\/([a-f0-9-]{36})\/events$/i);
  if(method==="GET" && capSessionEvents) {
    const afterSeq=Number(url.searchParams.get("after_seq")??"0");
    const afterControlSeq=Number(url.searchParams.get("after_control_seq")??"0");
    const afterSignalSeq=Number(url.searchParams.get("after_signal_seq")??"0");
    const payload=await transaction(db=>pollCaptureSessionEvents(
      db,
      actorRequired(actor),
      idSchema.parse(capSessionEvents[1]),
      Number.isFinite(afterSeq)?afterSeq:0,
      Number.isFinite(afterControlSeq)?afterControlSeq:0,
      Number.isFinite(afterSignalSeq)?afterSignalSeq:0,
    ));
    if(url.searchParams.get("format")==="sse") {
      const sseBody=`id: ${payload.max_seq}\nevent: capture_channel_snapshot\ndata: ${JSON.stringify(payload)}\n\n`;
      return new Response(sseBody,{status:200,headers:{"content-type":"text/event-stream; charset=utf-8","cache-control":"no-store"}});
    }
    return json(payload);
  }
  const capNextPhoto=path.match(/^\/staff\/capture\/sessions\/([a-f0-9-]{36})\/browser-photo$/i);
  const browserCaptureKind=z.enum(["photo","video","both"]);
  if(method==="GET" && capNextPhoto) {
    const session=idSchema.parse(capNextPhoto[1]);
    const recording=url.searchParams.get("recording");
    if(recording) return json(await transaction(db=>browserRecordingStatus(db,actorRequired(actor),session,idSchema.parse(recording))));
    const kind=browserCaptureKind.parse(url.searchParams.get("kind") ?? "photo");
    return json(await transaction(db=>nextBrowserPhoto(db,actorRequired(actor),session,kind)));
  }
  if(method==="POST" && capNextPhoto) {
    return staffControlWrite(req,path,actor,z.object({command_id:idSchema,kind:browserCaptureKind.default("photo")}),
      (db,a,b)=>claimBrowserPhoto(db,a,idSchema.parse(capNextPhoto[1]),b.command_id,b.kind));
  }
  const capSessionTelemetry=path.match(/^\/staff\/capture\/sessions\/([a-f0-9-]{36})\/telemetry$/i);
  if(method==="POST" && capSessionTelemetry) {
    return staffControlWrite(req,path,actor,updateTelemetrySchema,(db,a,b)=>updateCaptureSessionTelemetry(db,a,idSchema.parse(capSessionTelemetry[1]),b));
  }
  const capContextGuard=path.match(/^\/staff\/capture\/sessions\/([a-f0-9-]{36})\/context-switch-guard$/i);
  if(method==="GET" && capContextGuard) {
    return json(await transaction(db=>checkContextSwitchGuard(db,actorRequired(actor),idSchema.parse(capContextGuard[1]))));
  }
  const capRtcCreds=path.match(/^\/staff\/capture\/sessions\/([a-f0-9-]{36})\/rtc-credentials$/i);
  if(method==="POST" && capRtcCreds) {
    return staffControlWrite(req,path,actor,z.object({}),(db,a)=>issueEphemeralRtcCredentials(db,a,idSchema.parse(capRtcCreds[1])));
  }
  const capRtcSignals=path.match(/^\/staff\/capture\/sessions\/([a-f0-9-]{36})\/rtc-signals$/i);
  if(method==="GET" && capRtcSignals) {
    const sender=z.enum(["pc_controller","mobile_camera"]).parse(url.searchParams.get("sender"));
    const after=z.coerce.number().int().nonnegative().parse(url.searchParams.get("after")??"0");
    return json(await transaction(db=>listBrowserRtcSignals(db,actorRequired(actor),idSchema.parse(capRtcSignals[1]),after,sender)));
  }
  if(method==="POST" && capRtcSignals) {
    return staffControlWrite(req,path,actor,postWebRtcSignalSchema,(db,a,b)=>postWebRtcSignal(db,a,idSchema.parse(capRtcSignals[1]),b),201);
  }
  const capCmdEvent=path.match(/^\/staff\/capture\/commands\/([a-f0-9-]{36})\/events$/i);
  if(method==="POST" && capCmdEvent) {
    return staffControlWrite(req,path,actor,recordCommandEventSchema,(db,a,b)=>recordCaptureCommandEvent(db,a,idSchema.parse(capCmdEvent[1]),b),201);
  }
  if(method==="POST" && path==="/staff/capture/local-queue") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=registerLocalQueueItemSchema.parse(await input(req));
    const res=await staffControlOnce(req,path,a,key,data,db=>registerLocalPersistedCapture(db,a,data)) as {replayed?:boolean};
    return json(res,res.replayed?200:201);
  }
  const capQueueProgress=path.match(/^\/staff\/capture\/local-queue\/([a-f0-9-]{36})\/progress$/i);
  if((method==="PATCH" || method==="POST") && capQueueProgress) {
    return extraWrite(req,path,actor,updateLocalUploadProgressSchema,(db,a,b)=>updateLocalUploadProgress(db,a,idSchema.parse(capQueueProgress[1]),b));
  }
  const capQueueVerify=path.match(/^\/staff\/capture\/local-queue\/([a-f0-9-]{36})\/verify-evidence$/i);
  if(method==="POST" && capQueueVerify) {
    return extraWrite(req,path,actor,verifyQueueEvidenceSchema,(db,a,b)=>linkAndVerifyQueueItemEvidence(db,a,idSchema.parse(capQueueVerify[1]),b));
  }
  const capQueueCleanupAuth=path.match(/^\/staff\/capture\/local-queue\/([a-f0-9-]{36})\/authorize-cleanup$/i);
  if(method==="POST" && capQueueCleanupAuth) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>authorizeLocalDeviceCleanup(db,a,idSchema.parse(capQueueCleanupAuth[1])));
  }
  const capQueueCleaned=path.match(/^\/staff\/capture\/local-queue\/([a-f0-9-]{36})\/mark-cleaned$/i);
  if(method==="POST" && capQueueCleaned) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>markLocalDeviceCleaned(db,a,idSchema.parse(capQueueCleaned[1])));
  }
  if(method==="GET" && path==="/staff/admin/capture/turn-config") {
    const wh=url.searchParams.get("warehouse_id")??undefined;
    return json(await transaction(db=>getTurnRelayConfigSummary(db,actorRequired(actor),wh)));
  }
  if(method==="PUT" && path==="/staff/admin/capture/turn-config") {
    return extraWrite(req,path,actor,upsertTurnConfigSchema,(db,a,b)=>upsertTurnRelayConfig(db,a,b,staffSessionHash));
  }
  if(method==="POST" && path==="/staff/admin/capture/native-releases") {
    return extraWrite(req,path,actor,createNativeReleaseSchema,(db,a,b)=>createNativeCaptureRelease(db,a,b,staffSessionHash),201);
  }
  const capRelActivate=path.match(/^\/staff\/admin\/capture\/native-releases\/([a-f0-9-]{36})\/activate$/i);
  if(method==="POST" && capRelActivate) {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>activateNativeCaptureRelease(db,a,idSchema.parse(capRelActivate[1]),staffSessionHash));
  }
  const capRelRollback=path.match(/^\/staff\/admin\/capture\/native-releases\/([a-f0-9-]{36})\/rollback$/i);
  if(method==="POST" && capRelRollback) {
    return extraWrite(req,path,actor,rollbackNativeReleaseSchema,(db,a,b)=>rollbackNativeCaptureRelease(db,a,idSchema.parse(capRelRollback[1]),b,staffSessionHash));
  }

  return null;
}

async function handleWave78LaborVerificationRoutes(req:Request,path:string,url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/staff/admin/labor-verification/overview") {
    const q={
      warehouse_id:url.searchParams.get("warehouse_id")??undefined,
      evidence_mode:url.searchParams.get("evidence_mode")??undefined,
    };
    return json(await transaction(db=>getLaborVerificationOverview(db,actorRequired(actor),q)));
  }
  if(method==="POST" && path==="/staff/admin/labor-verification/campaigns") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createLaborVerificationCampaign(db,a,b),201);
  }
  const obsRoute=path.match(/^\/staff\/admin\/labor-verification\/campaigns\/([a-f0-9-]{36})\/observations$/i);
  if(obsRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>ingestLaborVerificationObservation(db,a,idSchema.parse(obsRoute[1]),b),201);
  }
  const compRoute=path.match(/^\/staff\/admin\/labor-verification\/campaigns\/([a-f0-9-]{36})\/compute$/i);
  if(compRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>computeLaborVerificationSnapshot(db,a,idSchema.parse(compRoute[1]),b),201);
  }
  return null;
}

async function handleWave79ExceptionProfitRoutes(req:Request,path:string,url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/staff/admin/overview") {
    return json(await transaction(db=>getAdminExecutiveOverview(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/staff/admin/exceptions") {
    const q={
      domain:url.searchParams.get("domain")??undefined,
      severity:url.searchParams.get("severity")??undefined,
      warehouse_id:url.searchParams.get("warehouse_id")??undefined,
      triage_status:url.searchParams.get("triage_status")??undefined,
      assigned_to:url.searchParams.get("assigned_to")??undefined,
      include_closed:url.searchParams.get("include_closed")??undefined,
      limit:url.searchParams.get("limit")??undefined,
    };
    return json(await transaction(db=>listUnifiedExceptions(db,actorRequired(actor),q)));
  }
  const triageRoute=path.match(/^\/staff\/admin\/exceptions\/([^/]+)\/triage$/);
  if(triageRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>triageUnifiedException(db,a,triageRoute[1],b));
  }
  if(method==="GET" && path==="/staff/admin/profit-analytics") {
    const q={
      from:url.searchParams.get("from")??undefined,
      to:url.searchParams.get("to")??undefined,
      org_id:url.searchParams.get("org_id")??undefined,
      include_test:url.searchParams.get("include_test")??undefined,
    };
    return json(await transaction(db=>getRealProfitAnalytics(db,actorRequired(actor),q)));
  }
  if(method==="POST" && path==="/staff/admin/profit-analytics/preflight-rux10") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>runProfitPreflightRux10(db,a,b),201);
  }
  if(method==="GET" && path==="/staff/admin/storage-accounting") {
    const orgId=url.searchParams.get("org_id")?.trim()||null;
    if(orgId) idSchema.parse(orgId);
    return json(await transaction(db=>getStaffStorageAccounting(db,actorRequired(actor),orgId)));
  }
  if(method==="GET" && path==="/staff/admin/finance/orders") {
    const q={
      from:url.searchParams.get("from")??undefined,
      to:url.searchParams.get("to")??undefined,
      org_id:url.searchParams.get("org_id")??undefined,
      include_test:url.searchParams.get("include_test")??undefined,
      limit:url.searchParams.get("limit")??undefined,
    };
    return json(await transaction(db=>getAdminFinanceOrders(db,actorRequired(actor),q)));
  }
  if(method==="GET" && path==="/staff/admin/finance/orders.csv") {
    const sess=hash(getCookie(req,"session"));
    const q={
      from:url.searchParams.get("from")??undefined,
      to:url.searchParams.get("to")??undefined,
      org_id:url.searchParams.get("org_id")??undefined,
      include_test:url.searchParams.get("include_test")??undefined,
      limit:url.searchParams.get("limit")??undefined,
    };
    const csv=await transaction(db=>exportAdminFinanceOrdersCsv(db,actorRequired(actor),sess,q));
    return new Response(csv,{
      status:200,
      headers:{
        "content-type":"text/csv; charset=utf-8",
        "content-disposition":'attachment; filename="finance-orders.csv"',
        "cache-control":"no-store",
        "x-content-type-options":"nosniff",
      },
    });
  }
  return null;
}

async function handleWave81CommercialApprovalRoutes(req:Request,path:string,_url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/staff/admin/commercial-approval/overview") {
    return json(await transaction(db=>getCommercialApprovalOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/commercial-approval/packages") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>prepareCommercialApprovalPackage(db,a,b),201);
  }
  const decideRoute=path.match(/^\/staff\/admin\/commercial-approval\/packages\/([a-f0-9-]{36})\/decide$/i);
  if(decideRoute && method==="POST") {
    const sess=hash(getCookie(req,"session"));
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>decideCommercialApprovalPackage(db,a,sess,idSchema.parse(decideRoute[1]),b));
  }
  return null;
}

async function handleWave76MobileWorkbenchRoutes(req:Request,path:string,url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  const sess=hash(getCookie(req,"session"));
  if(method==="GET" && path==="/staff/mobile/home") {
    return json(await transaction(db=>getMobileWorkbenchHome(db,actorRequired(actor),sess)));
  }
  if(method==="POST" && path==="/staff/mobile/mode-switch") {
    return staffControlWrite(req,path,actor,z.unknown(),(db,a,b)=>switchMobileTerminalMode(db,a,b,sess));
  }
  if(method==="POST" && path==="/staff/mobile/scan") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileScanCode(db,a,b,sess));
  }
  if(method==="POST" && path==="/staff/mobile/scan/image") {
    csrf(req);
    const a=actorRequired(actor);
    await transaction(db=>requireMobileScan(db,a,sess));
    guard(Number(req.headers.get("content-length")??0)<=2_101_248,"BODY_TOO_LARGE","Scan image is too large.",413);
    const file=(await req.formData()).get("image");
    guard(file instanceof File && file.type==="image/jpeg" && file.size>0 && file.size<=2*1024*1024,
      "FILE_INVALID","Choose a JPEG image up to 2 MB.",422);
    const decoded=await decodeLabelImage(Buffer.from(await file.arrayBuffer()),4_000_000);
    guard(decoded.decoded && decoded.code,"BARCODE_NOT_DECODED","无法识别条码，请对准完整的运单或标签后重试。",422);
    return json(await transaction(db=>mobileScanCode(db,a,{code:decoded.code},sess)));
  }
  if(method==="POST" && path==="/staff/mobile/receiving/intake") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileReceiveParcel(db,a,b,sess),201);
  }
  if(method==="POST" && path==="/staff/mobile/exceptions") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileReportException(db,a,b,sess),201);
  }
  if(method==="GET" && path==="/staff/mobile/inbox") {
    const q=staffNotificationQuerySchema.parse({
      category:url.searchParams.get("category")??undefined,
      unread:url.searchParams.get("unread")??undefined,
      before:url.searchParams.get("before")??undefined,
    });
    return json(await transaction(db=>mobileListInbox(db,actorRequired(actor),q,sess)));
  }
  const mobRead=path.match(/^\/staff\/mobile\/inbox\/([a-f0-9-]{36})\/read$/i);
  if(mobRead && method==="POST") {
    return extraWrite(req,path,actor,z.object({}).optional(),(db,a)=>mobileMarkInboxRead(db,a,idSchema.parse(mobRead[1]),sess));
  }
  if(method==="POST" && path==="/staff/mobile/offline-drafts/sync") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>syncMobileOfflineDrafts(db,a,b,sess));
  }
  // TASK-214B: Real Mobile Full Operations (Putaway/Move, Stocktake, Pick/Pack/Seal, Waybill & Handover)
  if(method==="POST" && path==="/staff/mobile/inventory/putaway") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileExecutePutawayMove(db,a,b,sess,"putaway"));
  }
  if(method==="POST" && path==="/staff/mobile/inventory/move") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileExecutePutawayMove(db,a,b,sess,"move"));
  }
  if(method==="GET" && path==="/staff/mobile/stocktakes") {
    return json(await transaction(db=>mobileListStocktakes(db,actorRequired(actor),sess)));
  }
  if(method==="POST" && path==="/staff/mobile/inventory/stocktake") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileScanStocktakeItem(db,a,b,sess));
  }
  if(method==="POST" && path==="/staff/mobile/inventory/stocktake/submit") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileSubmitStocktake(db,a,b,sess));
  }
  if(method==="GET" && path==="/staff/mobile/pick-pack/jobs") {
    const q={
      status:url.searchParams.get("status")??undefined,
      warehouse_id:url.searchParams.get("warehouse_id")??undefined,
    };
    return json(await transaction(db=>mobileListPickPackJobs(db,actorRequired(actor),q,sess)));
  }
  if(method==="POST" && path==="/staff/mobile/inventory/pick") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=z.unknown().parse(await input(req));
    return json(await runIdempotentExternal(a.id+":"+path,key,data,()=>mobilePickScanIsolated(a,data,sess)));
  }
  if(method==="POST" && path==="/staff/mobile/inventory/pack") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileUpsertPackCarton(db,a,b,sess));
  }
  if(method==="POST" && path==="/staff/mobile/inventory/seal") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>mobileSealPackCarton(db,a,b,sess));
  }
  if(method==="POST" && path==="/staff/mobile/inventory/waybill") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=z.unknown().parse(await input(req));
    return json(await runIdempotentExternal(a.id+":"+path,key,data,()=>mobileRegisterCartonWaybillIsolated(a,data,sess)));
  }
  if(method==="POST" && path==="/staff/mobile/inventory/handover") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=z.unknown().parse(await input(req));
    return json(await mobileHandoverCartonIsolated(a,data,sess,{scope:a.id+":"+path,key}));
  }
  return null;
}

async function handleWave75MonitoringRoutes(req:Request,path:string,_url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/health/live") {
    return json(getPublicLiveness());
  }
  if(method==="GET" && path==="/health/ready") {
    const ready=await getPublicReadiness(pool);
    return json(ready.body,ready.httpStatus);
  }
  if(method==="GET" && path==="/staff/admin/monitoring/overview") {
    return json(await transaction(db=>getMonitoringOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/monitoring/probe") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>runMonitoringProbeSweep(db,a,b,hash(getCookie(req,"session"))),201);
  }
  if(method==="POST" && path==="/staff/admin/monitoring/checks") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>runPeriodicOpsCheck(db,a,b,hash(getCookie(req,"session"))),201);
  }
  if(method==="POST" && path==="/staff/admin/monitoring/alerts/dispatch") {
    csrf(req);
    const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=z.object({}).optional().parse(await input(req));
    return json(await runIdempotentExternal(a.id+":"+path,key,data,()=>dispatchQueuedMonitoringAlerts(a,hash(getCookie(req,"session")))));
  }
  const ackRoute=path.match(/^\/staff\/admin\/monitoring\/alerts\/([a-f0-9-]{36})\/ack$/i);
  if(ackRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),
      (db,a,b)=>acknowledgeMonitoringAlert(db,a,idSchema.parse(ackRoute[1]),b,hash(getCookie(req,"session"))));
  }
  const resolveRoute=path.match(/^\/staff\/admin\/monitoring\/alerts\/([a-f0-9-]{36})\/resolve$/i);
  if(resolveRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),
      (db,a,b)=>resolveMonitoringAlert(db,a,idSchema.parse(resolveRoute[1]),b,hash(getCookie(req,"session"))));
  }
  const chRoute=path.match(/^\/staff\/admin\/monitoring\/channels\/([a-z0-9._-]+)$/i);
  if(chRoute && (method==="PUT" || method==="POST")) {
    return extraWrite(req,path,actor,z.unknown(),
      (db,a,b)=>updateMonitoringAlertChannel(db,a,decodeURIComponent(chRoute[1]),b,hash(getCookie(req,"session"))));
  }
  const safeRetryRoute=path.match(/^\/staff\/admin\/monitoring\/jobs\/([0-9]+)\/safe-retry$/);
  if(safeRetryRoute && method==="POST") {
    const id=z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n).parse(safeRetryRoute[1]);
    return extraWrite(req,path,actor,z.object({attempts:z.number().int().positive(),reason:z.string().trim().min(4).max(1000)}).strict(),
      (db,a,b)=>retryFailedJob(db,a,id,b.attempts,b.reason,hash(getCookie(req,"session"))));
  }
  return null;
}

async function handleWave74BackupRoutes(req:Request,path:string,_url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/staff/admin/backups/overview") {
    return json(await transaction(db=>getBackupRecoveryCenterOverview(db,actorRequired(actor))));
  }
  if(method==="PUT" && path==="/staff/admin/backups/policy") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>updateBackupPolicy(db,a,b,hash(getCookie(req,"session"))));
  }
  if(method==="POST" && path==="/staff/admin/backups/runs") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>createLogicalBackupRun(db,a,b,hash(getCookie(req,"session"))),201);
  }
  const verifyRestoreRoute=path.match(/^\/staff\/admin\/backups\/runs\/([a-f0-9-]{36})\/verify-restore$/i);
  if(verifyRestoreRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),
      (db,a,b)=>executeIsolatedRestoreVerification(db,a,idSchema.parse(verifyRestoreRoute[1]),b,hash(getCookie(req,"session"))),201);
  }
  if(method==="POST" && path==="/staff/admin/backups/restore-approvals") {
    return extraWrite(req,path,actor,z.unknown(),(db,a,b)=>requestProductionRestoreApproval(db,a,b,hash(getCookie(req,"session"))),201);
  }
  const decideApprovalRoute=path.match(/^\/staff\/admin\/backups\/restore-approvals\/([a-f0-9-]{36})\/decide$/i);
  if(decideApprovalRoute && method==="POST") {
    return extraWrite(req,path,actor,z.unknown(),
      (db,a,b)=>decideProductionRestoreApproval(db,a,idSchema.parse(decideApprovalRoute[1]),b,hash(getCookie(req,"session"))));
  }
  return null;
}

async function handleWave72ConfigRoutes(req:Request,path:string,_url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/staff/admin/config/inventory") {
    return json(await transaction(db=>getGlobalConfigInventory(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/staff/admin/config/export") {
    return json(await transaction(db=>exportSanitizedConfigInventory(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/config/verify") {
    return extraWrite(req,path,actor,z.object({}).optional(),(db,a)=>runGlobalConfigConsistencyVerification(db,a),201);
  }
  const cfgApproveRoute=path.match(/^\/staff\/admin\/config\/([a-z0-9._-]+)\/versions\/([a-f0-9-]{36})\/approve$/i);
  if(cfgApproveRoute && method==="POST") {
    return extraWrite(req,path,actor,z.object({note:z.string().trim().max(500).optional()}).optional(),
      (db,a,b)=>approvePublishConfigVersion(db,a,decodeURIComponent(cfgApproveRoute[1]),idSchema.parse(cfgApproveRoute[2]),b,hash(getCookie(req,"session"))));
  }
  const cfgRollbackRoute=path.match(/^\/staff\/admin\/config\/([a-z0-9._-]+)\/rollback$/i);
  if(cfgRollbackRoute && method==="POST") {
    return extraWrite(req,path,actor,z.object({
      target_version_id:idSchema,
      reason:z.string().trim().min(2).max(600),
    }),(db,a,b)=>rollbackGovernedConfigKey(db,a,decodeURIComponent(cfgRollbackRoute[1]),b,hash(getCookie(req,"session"))));
  }
  const cfgKeyRoute=path.match(/^\/staff\/admin\/config\/([a-z0-9._-]+)$/i);
  if(cfgKeyRoute) {
    const keyName=decodeURIComponent(cfgKeyRoute[1]);
    if(method==="GET") {
      return json(await transaction(db=>getGovernedConfigKeyDetail(db,actorRequired(actor),keyName)));
    }
    if(method==="PUT" || method==="POST") {
      return extraWrite(req,path,actor,z.object({
        value:z.unknown(),
        change_reason:z.string().trim().min(2).max(600),
        mode:z.enum(["draft","publish"]).optional(),
        expected_updated_at:z.string().nullable().optional(),
      }),(db,a,b)=>saveGovernedConfigKey(db,a,keyName,b,hash(getCookie(req,"session"))));
    }
  }
  return null;
}

async function handleWave71ReconciliationRoutes(req:Request,path:string,url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/staff/admin/reconciliation/overview") {
    return json(await transaction(db=>getSixDimReconciliationOverview(db,actorRequired(actor))));
  }
  if(method==="POST" && path==="/staff/admin/reconciliation/scan") {
    return extraWrite(req,path,actor,z.object({
      dimensions:z.array(z.enum(RECONCILIATION_DIMENSIONS)).min(1).max(6).optional(),
      scope_org_id:idSchema.optional(),
      scope_warehouse_id:idSchema.optional(),
      run_mode:z.enum(["manual_full","manual_targeted","scheduled","post_compensation_reverify"]).optional(),
    }),(db,a,b)=>runSixDimReconciliationScan(db,a,b),201);
  }
  if(method==="GET" && path==="/staff/admin/reconciliation/scans") {
    const limit=url.searchParams.get("limit")?z.coerce.number().int().min(1).max(100).parse(url.searchParams.get("limit")):undefined;
    return json(await transaction(db=>listReconciliationScans(db,actorRequired(actor),limit)));
  }
  if(method==="GET" && path==="/staff/admin/reconciliation/discrepancies") {
    return json(await transaction(db=>listReconciliationDiscrepancies(db,actorRequired(actor),{
      dimension:url.searchParams.get("dimension")??undefined,
      status:url.searchParams.get("status")??undefined,
      severity:url.searchParams.get("severity")??undefined,
      q:url.searchParams.get("q")??undefined,
      page:url.searchParams.get("page")?z.coerce.number().int().min(1).max(10000).parse(url.searchParams.get("page")):undefined,
      limit:url.searchParams.get("limit")?z.coerce.number().int().min(1).max(100).parse(url.searchParams.get("limit")):undefined,
    })));
  }
  const reconDetail=path.match(/^\/staff\/admin\/reconciliation\/discrepancies\/([a-f0-9-]{36})$/i);
  if(reconDetail && method==="GET") {
    return json(await transaction(db=>getReconciliationDiscrepancyDetail(db,actorRequired(actor),idSchema.parse(reconDetail[1]))));
  }
  const reconAck=path.match(/^\/staff\/admin\/reconciliation\/discrepancies\/([a-f0-9-]{36})\/acknowledge$/i);
  if(reconAck && method==="POST") {
    return extraWrite(req,path,actor,z.object({owner_user_id:idSchema.optional()}),(db,a,b)=>
      acknowledgeReconciliationDiscrepancy(db,a,idSchema.parse(reconAck[1]),b));
  }
  const reconComp=path.match(/^\/staff\/admin\/reconciliation\/discrepancies\/([a-f0-9-]{36})\/compensate$/i);
  if(reconComp && method==="POST") {
    return extraWrite(req,path,actor,z.object({
      action_kind:z.enum(COMPENSATION_ACTION_KINDS),
      reason:z.string().trim().min(2).max(1000),
      approved_by:idSchema.optional(),
    }),(db,a,b)=>executeDiscrepancyCompensation(db,a,idSchema.parse(reconComp[1]),b,hash(getCookie(req,"session"))));
  }
  if(method==="GET" && path==="/staff/admin/reconciliation/cross-links") {
    return json(await transaction(db=>getEntityCrossLinkGraph(db,actorRequired(actor),{
      entity_type:url.searchParams.get("entity_type")??"",
      entity_id:url.searchParams.get("entity_id")??"",
    })));
  }
  if(method==="GET" && path==="/staff/admin/reconciliation/merchant-currency") {
    const includeTest=url.searchParams.get("include_test")==="1";
    return json(await transaction(db=>getMerchantCurrencyConservationSummary(db,actorRequired(actor),{includeTest})));
  }
  return null;
}

async function handleWave70PrivacyRoutes(req:Request,path:string,url:URL,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  if(method==="GET" && path==="/me/privacy/obligations") {
    return json(await transaction(db=>{
      const a=actorRequired(actor);
      return evaluateCustomerClosureObligations(db,a.id,organization(a));
    }));
  }
  if(method==="GET" && path==="/me/privacy/requests") {
    return json(await transaction(db=>listCustomerPrivacyRequests(db,actorRequired(actor))));
  }
  const mePrivVerify=path.match(/^\/me\/privacy\/requests\/([a-f0-9-]{36})\/verify-identity$/i);
  if(mePrivVerify && method==="POST") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>
      verifyPrivacyRequestIdentity(db,a,idSchema.parse(mePrivVerify[1]),hash(getCookie(req,"session"))));
  }
  const mePrivWithdraw=path.match(/^\/me\/privacy\/requests\/([a-f0-9-]{36})\/withdraw$/i);
  if(mePrivWithdraw && method==="POST") {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().max(500).optional()}),(db,a,b)=>
      withdrawCustomerPrivacyRequest(db,a,idSchema.parse(mePrivWithdraw[1]),b.reason));
  }
  if(method==="POST" && path==="/me/privacy/exports") {
    return extraWrite(req,path,actor,z.object({
      request_id:idSchema.optional(),
      expires_hours:z.number().int().min(1).max(168).optional(),
    }),(db,a,b)=>createPrivacyExportBundle(db,a,b),201);
  }
  if(method==="GET" && path==="/me/privacy/exports") {
    return json(await transaction(async db=>({
      export_bundles:(await listCustomerPrivacyRequests(db,actorRequired(actor))).export_bundles,
    })));
  }
  const mePrivDownload=path.match(/^\/me\/privacy\/exports\/([a-f0-9-]{36})\/download$/i);
  if(mePrivDownload && method==="GET") {
    const tokenParam=url.searchParams.get("token")??undefined;
    const dl=await transaction(db=>downloadPrivacyExportBundle(db,actorRequired(actor),idSchema.parse(mePrivDownload[1]),tokenParam));
    return new Response(new Uint8Array(dl.data),{
      status:200,
      headers:{
        "content-type":"application/json; charset=utf-8",
        "content-disposition":`attachment; filename="${dl.filename}"`,
        "cache-control":"no-store",
      },
    });
  }
  const mePrivRevoke=path.match(/^\/me\/privacy\/exports\/([a-f0-9-]{36})\/revoke$/i);
  if(mePrivRevoke && method==="POST") {
    return extraWrite(req,path,actor,z.object({}),(db,a)=>
      revokePrivacyExportBundle(db,a,idSchema.parse(mePrivRevoke[1])));
  }
  if(method==="POST" && path==="/me/account/restrict") {
    return extraWrite(req,path,actor,z.object({reason:z.string().trim().min(2).max(500).optional()}),(db,a,b)=>
      restrictCustomerAccountForClosure(db,a,hash(getCookie(req,"session")),b));
  }
  if(method==="GET" && path==="/staff/privacy/policies") {
    return json(await transaction(db=>listPrivacyRetentionPolicies(db,actorRequired(actor))));
  }
  if(method==="GET" && path==="/staff/privacy/requests") {
    return json(await transaction(db=>listStaffPrivacyRequests(db,actorRequired(actor),{
      page:url.searchParams.has("page")?Number(url.searchParams.get("page")):undefined,
      status:url.searchParams.get("status")??undefined,
      q:url.searchParams.get("q")??undefined,
    })));
  }
  const staffPrivDetail=path.match(/^\/staff\/privacy\/requests\/([a-f0-9-]{36})$/i);
  if(staffPrivDetail && method==="GET") {
    return json(await transaction(db=>getStaffPrivacyRequestDetail(db,actorRequired(actor),idSchema.parse(staffPrivDetail[1]))));
  }
  const staffPrivReview=path.match(/^\/staff\/privacy\/requests\/([a-f0-9-]{36})\/review$/i);
  if(staffPrivReview && method==="POST") {
    return extraWrite(req,path,actor,z.object({
      note:z.string().trim().min(2).max(1000).optional(),
      mark_identity_verified:z.boolean().optional(),
      identity_verification_method:z.string().trim().min(2).max(80).optional(),
      allow_partial_retention_review:z.boolean().optional(),
    }),(db,a,b)=>reviewPrivacyRequest(db,a,idSchema.parse(staffPrivReview[1]),b));
  }
  const staffPrivApprove=path.match(/^\/staff\/privacy\/requests\/([a-f0-9-]{36})\/approve$/i);
  if(staffPrivApprove && method==="POST") {
    return extraWrite(req,path,actor,z.object({note:z.string().trim().min(2).max(1000).optional()}),(db,a,b)=>
      approvePrivacyRequest(db,a,idSchema.parse(staffPrivApprove[1]),b,hash(getCookie(req,"session"))));
  }
  const staffPrivExecute=path.match(/^\/staff\/privacy\/requests\/([a-f0-9-]{36})\/execute$/i);
  if(staffPrivExecute && method==="POST") {
    return extraWrite(req,path,actor,z.object({close_account_if_eligible:z.boolean().optional()}),(db,a,b)=>
      executePrivacyRequest(db,a,idSchema.parse(staffPrivExecute[1]),b,hash(getCookie(req,"session"))));
  }
  const staffPrivManualTask=path.match(/^\/staff\/privacy\/requests\/([a-f0-9-]{36})\/tasks\/([a-f0-9-]{36})\/manual-complete$/i);
  if(staffPrivManualTask && method==="POST") {
    return extraWrite(req,path,actor,z.object({
      completion_note:z.string().trim().min(4).max(800),
      external_ref:z.string().trim().max(120).optional(),
    }),(db,a,b)=>completeManualPrivacyTask(db,a,idSchema.parse(staffPrivManualTask[1]),idSchema.parse(staffPrivManualTask[2]),b,hash(getCookie(req,"session"))));
  }
  return null;
}
// The two publication routes share one production release. Sandbox and
// pending-review requests keep their existing idempotency semantics.
async function commercialPublicationWrite<S extends z.ZodType<{publication_scope?:string}>>(
  req:Request,path:string,actor:Actor|null,target:ProductionTarget,schema:S,
  publish:(db:DB,actor:Actor,data:z.output<S>)=>Promise<unknown>,
) {
  csrf(req);
  const a=actorRequired(actor), key=idSchema.parse(req.headers.get("idempotency-key"));
  const data=schema.parse(await input(req)), scope=a.id+":"+path;
  const production=data.publication_scope==="production";
  const result=await transaction(async db=>{
    if(production) {
      await lock(db,scope+":"+key);
      await requireCurrentLaunchOperator(db,a,hash(getCookie(req,"session")),"production");
    }
    let replay=true;
    const receipt=await idempotent(db,scope,key,data,()=>{
      replay=false;
      return publish(db,a,data);
    });
    return production && replay ? revalidatePublishedCommerce(db,a,target,receipt) : receipt;
  });
  return production ? privateJson(result) : json(result);
}

// Only personal control/lease actions take the staff gate. Handover, admin
// actions and the recovery/upload of existing originals have their own order.
function staffControlOnce<T>(req:Request,path:string,a:Actor,key:string,data:unknown,run:(db:DB)=>Promise<T>) {
  const sessionHash=hash(getCookie(req,"session"));
  return transaction(async db=>{
    await lockStaffControlSession(db,a,sessionHash);
    return idempotent(db,a.id+":"+path,key,data,()=>run(db));
  });
}
async function staffControlWrite<S extends z.ZodType>(req:Request,path:string,actor:Actor|null,schema:S,run:(db:DB,actor:Actor,data:z.output<S>)=>Promise<unknown>,status=200) {
  csrf(req);
  const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=schema.parse(await input(req));
  return json(await staffControlOnce(req,path,a,key,data,db=>run(db,a,data)),status);
}
// A receipt proves a past write, not current access to the parcel. Inspect
// only the request digest under the same key lock before reading any result.
// New commands retain the domain's org -> parcel -> bin lock order.
async function parcelReceiptOnce<T>(
  db:DB,req:Request,a:Actor,id:string,scope:string,key:string,data:unknown,run:()=>Promise<T>,
) {
  return scopedReceivingReceiptOnce(db,req,a,scope,key,data,["receiver","warehouse_admin"],async ()=>{
    const parcel=await one<{warehouse_id:string|null;location_id:string|null}>(db,
      "select warehouse_id,location_id from packages where id=$1 for share",[id]);
    return async current=>{await assertIntakeParcelAccess(db,current,parcel);};
  },run);
}
type ReceiptScopeLookup = () => Promise<(current:Actor)=>Promise<void>>;
async function scopedReceivingReceiptOnce<T>(
  db:DB,req:Request,a:Actor,scope:string,key:string,data:unknown,roles:readonly string[],
  loadScope:ReceiptScopeLookup,run:()=>Promise<T>,
) {
  await lock(db,scope+":"+key);
  const {rows:[prior]}=await db.query<{request_hash:string}>(
    "select request_hash from idempotency_keys where scope=$1 and key=$2 for share",[scope,key]);
  if(prior) {
    guard(prior.request_hash===hash(JSON.stringify(data)),"IDEMPOTENCY_CONFLICT","This key was used for a different request.");
    role(a,...roles);
    const recheck=await loadScope();
    const current=await requireLiveStaffSession(db,a.id,hash(getCookie(req,"session")));
    role(current,...roles);
    await recheck(current);
  }
  return idempotent(db,scope,key,data,run);
}
async function scopedReceivingReceiptWrite<S extends z.ZodType>(
  req:Request,path:string,actor:Actor|null,schema:S,roles:readonly string[],
  loadScope:(db:DB,input:z.output<S>)=>ReturnType<ReceiptScopeLookup>,
  run:(db:DB,actor:Actor,data:z.output<S>)=>Promise<unknown>,status=200,
) {
  csrf(req);
  const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
  const body=schema.parse(await input(req));
  return json(await transaction(db=>scopedReceivingReceiptOnce(db,req,a,a.id+":"+path,key,body,roles,
    ()=>loadScope(db,body),()=>run(db,a,body))),status);
}
async function parcelReceiptWrite<S extends z.ZodType>(
  req:Request,path:string,actor:Actor|null,packageId:string,schema:S,
  run:(db:DB,actor:Actor,id:string,data:z.output<S>)=>Promise<unknown>,status=200,
) {
  csrf(req);
  const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key"));
  const data=schema.parse(await input(req)),id=idSchema.parse(packageId);
  return json(await transaction(db=>parcelReceiptOnce(db,req,a,id,a.id+":"+path,key,data,()=>run(db,a,id,data))),status);
}
async function extraWrite<S extends z.ZodType>(req:Request,path:string,actor:Actor|null,schema:S,run:(db:DB,actor:Actor,data:z.output<S>)=>Promise<unknown>,status=200) {
  csrf(req);
  const a=actorRequired(actor),key=idSchema.parse(req.headers.get("idempotency-key")),data=schema.parse(await input(req));
  return json(await transaction(db=>idempotent(db,a.id+":"+path,key,data,()=>run(db,a,data))),status);
}
async function runIdempotentExternal<T>(scope:string,key:string,payload:unknown,fn:()=>Promise<T>):Promise<T> {
  const digest=hash(JSON.stringify(payload));
  const cached=await transaction(async db=>{
    await lock(db,scope+":"+key);
    const prev=(await db.query<{request_hash:string;response:T}>("select request_hash,response from idempotency_keys where scope=$1 and key=$2",[scope,key])).rows[0];
    if(prev) {
      guard(prev.request_hash===digest,"IDEMPOTENCY_CONFLICT","This key was used for a different request.");
      return {hit:true as const,response:prev.response};
    }
    return {hit:false as const};
  });
  if(cached.hit) return cached.response;
  const result=await fn();
  await transaction(async db=>{
    await lock(db,scope+":"+key);
    const exists=(await db.query("select 1 from idempotency_keys where scope=$1 and key=$2",[scope,key])).rowCount;
    if(!exists) {
      await db.query("insert into idempotency_keys(scope,key,request_hash,response) values($1,$2,$3,$4)",[scope,key,digest,JSON.stringify(result)]);
    }
  });
  return result;
}

// The request is validated against the operation's OpenAPI schema before dispatch.
async function dispatch(db:DB,actor:Actor,id:string,op:string,b:Record<string,any>,req:Request) {
  if(op==="getQuotePolicy") {role(actor,"super_admin");return quotePolicy(db);}
  if(op==="saveQuotePolicy") return saveQuotePolicy(db,actor,quotePolicyInput.parse(b),hash(getCookie(req,"session")));
  switch(op) {
    case "confirmOcrCandidates": return confirmOcrCandidates(db,actor,id,b.candidate_ids,b.edits);
    case "listIntakeClaims": {
      const page=z.coerce.number().int().min(1).max(10000).parse(new URL(req.url).searchParams.get("page")??1);
      return customerIntakeClaims(db,actor,page);
    }
    // Authorization, schema and exact idempotent replays are handled before dispatch.
    // A fresh request must never create or re-price a fixed-SKU order.
    case "createDraft":
    case "editDraft":
    case "quoteOrder":
    case "issueManualQuote":
    case "submitOrder": return retiredOrderEntry(db,actor,op);
    case "orderPayment": return orderPayment(db,actor,id);
    case "adviseParcel": return advise(db,actor,b as Parameters<typeof advise>[2]);
    case "lookupParcel": return lookup(db,actor,b as Parameters<typeof lookup>[2]);
    case "checkIn": return checkIn(db,actor,b as Parameters<typeof checkIn>[2]);
    case "intakeItems": return intakeItems(db,actor,id,b as Parameters<typeof intakeItems>[3]);
    case "assignItem": return assign(db,actor,id,b as Parameters<typeof assign>[3]);
    case "startTask": return startTask(db,actor,id,b.revision);
    case "recordResults": return recordResults(db,actor,id,b.revision,b.results);
    case "submitTask": return submitTask(db,actor,id,b.revision);
    case "submitReport": return submitReport(db,actor,id,b.revision,b.task_ids);
    case "approveReport": return approveReport(db,actor,id,b.revision,b.checklist);
    case "returnReport": return returnReport(db,actor,id,b.revision,b.reason);
    case "instruct": return instruct(db,actor,b.item_id,b as Parameters<typeof instruct>[3],id);
    case "instructWithoutOrder": return instruct(db,actor,id,b as Parameters<typeof instruct>[3]);
    case "planBatch": return planBatch(db,actor,b.disposition_ids);
    case "confirmBatch": return confirmBatch(db,actor,id,b.revision);
    case "quoteBatch": return quoteBatch(db,actor,id,b.revision,b.rate_version_id,b.parcels);
    case "acceptShippingQuote": return acceptQuote(db,actor,id,b.revision);
    case "packShipment": return packShipment(db,actor,id,b as Parameters<typeof packShipment>[3]);
    case "handover": return handover(db,actor,id,b as Parameters<typeof handover>[3]);
    case "receiveShipmentReturn": return receiveReturn(db,actor,id,b as Parameters<typeof receiveReturn>[3]);
    case "trackInbound":
    case "trackOutbound":
      return tracking(db,actor,id,op==="trackInbound"?"advice":"shipment",new URL(req.url).searchParams.get("locale")??"en");
    case "ownedItems": return {items:(await items(db,actor)).map(x=>({item_id:x.item_id,code:x.code,custody_state:x.custody_state,allowed_actions:x.allowed_actions}))};
    case "updateCustomerPreferences": return updateCustomerPreferences(db,actor,b);
    case "billing": return {charges:(await bills(db,actor)).map(x=>({
      charge_item_id:x.charge_item_id,purpose:x.purpose,state:x.state,amount_cents:x.amount_cents,currency:x.currency,
      refunded_cents:x.refunded_cents,order_ids:x.order_ids,
      ...(x.posted_at?{posted_at:x.posted_at}:{}),
      ...(x.batch_id?{batch_id:x.batch_id}:{}),
      ...(x.instruction_id?{instruction_id:x.instruction_id}:{}),
      ...(x.latest_attempt_state?{latest_attempt_state:x.latest_attempt_state}:{}),
    }))};
    case "references": return {items:await referenceSamples(db,actor)};
    case "requestRefund": return refundRequest(db,actor,b.payment_id,b.amount_cents,b.reason,id);
    case "requestPaymentRefund": return refundRequest(db,actor,id,b.amount_cents,b.reason);
    case "approveRefund": return refundApprove(db,actor,id,b.revision,hash(getCookie(req,"session")));
    case "proposeScope": return scopeProposal(db,actor,id,b as Parameters<typeof scopeProposal>[3]);
    case "acceptScope": return acceptScope(db,actor,id,b.revision);
    case "renewScopeSupplement": return renewScopeSupplement(db,actor,id,b.charge_item_id);
    case "amendReport": return amendReport(db,actor,id,amendReportInput.parse(b));
    case "editReportRevision": return editReportRevision(db,actor,id,revisionChanges.parse(b));
    case "submitReportRevision": return submitReportRevision(db,actor,id,b.revision);
    case "reportPDF": {
      const n=Number(new URL(req.url).pathname.match(/\/versions\/(\d+)\/pdf$/)?.[1]);
      const r=await readReport(db,actor,id,n);
      requirePublishedPdf(r.pdf_key,r.pdf_sha256);
      const expires=Date.now()+300000;
      const query=new URLSearchParams({expires:String(expires),sig:reportDownloadSignature(actor.id,r.id,expires)});
      return {version:r.version,url:`${appOrigin()}/api/v1/orders/${id}/report/versions/${n}/file?${query}`,expires_at:new Date(expires)};
    }
    default: throw new Problem("NOT_IMPLEMENTED","This operation is still being implemented.",501);
  }
}
export async function handle(req:Request,path:string) {
  let actor:Actor|null=null;
  try {
    actor=await actorFrom(req);
    if(req.method==="POST" && path==="/staff/me/password") {
      csrf(req);
      const who=actorRequired(actor);
      guard(who.kind==="staff","FORBIDDEN","Staff session required.",403);
      // Never replay a successful credential change from the general write cache
      // or store a fingerprint of a password-bearing request.
      const data=staffPasswordChangeSchema.parse(await input(req));
      const changed=await transaction(db=>changeStaffPassword(db,who,data,hash(getCookie(req,"session"))));
      guard(changed,"STAFF_PASSWORD_VERIFICATION_FAILED","Check your current password and a fresh authenticator code.",403);
      return privateJson({changed:true,sign_in_required:true},200,[cookie("session","",0),csrfCookie("",0)]);
    }
    const entry=operations.find(e=>e.method===req.method && e.re.test(path));
    if(!entry) {
      const response=await extras(req,path,actor);
      if(response) return response;
      const notFound=json({error:{code:"NOT_FOUND",message:"This endpoint does not exist."}},404);
      return isPrivatePublicRoute(path)?privateShareResponse(notFound):notFound;
    }
    const {op,validate,status,re}=entry;
    const args=re.exec(path)?.slice(1)??[];
    const pathParams=op.parameters.filter(p=>p.in==="path");
    for(const [i,arg] of args.entries()) {
      if(pathParams[i]?.schema.type==="integer") z.coerce.number().int().positive().parse(arg);
      else idSchema.parse(arg);
    }
    if(req.method!=="GET") csrf(req,op.operationId==="completeRegistration"?"onboarding":"session");
    const data=validate?await input(req):{};
    if(validate && !validate(data)) throw new Problem("INVALID_REQUEST",`Check the submitted fields: ${validate.errors?.[0]?.instancePath??""} ${validate.errors?.[0]?.message??""}`,422);
    const key=op.parameters.some(p=>p.in==="header" && p.name.toLowerCase()==="idempotency-key")
      ?idSchema.parse(req.headers.get("idempotency-key")):null;
    if(op.operationId==="completeRegistration") {
      const cookieLoc=normalizeLocaleTag(getCookie(req,"qcw_locale"));
      const initialLocale=cookieLoc==="en-US"||cookieLoc==="zh-CN"?cookieLoc:undefined;
      const result=await completeRegistration(getCookie(req,"qcw_onboarding"),getCookie(req,"qcw_browser"),data.terms_version_ids,initialLocale);
      return json(result.profile,status,[cookie("session",result.secret,2592000),csrfCookie(csrfTokenFor(result.secret),2592000),cookie("qcw_onboarding","",0)]);
    }
    const a=actorRequired(actor);
    guard(a.kind==="customer"?op["x-roles"].includes("customer"):op["x-roles"].some(r=>a.roles.includes(r)),
      "FORBIDDEN","This action requires a different role.",403);
    if(op.operationId==="requestIntakeClaim") {
      guard(key,"INVALID_REQUEST","Provide an idempotency key.",422);
      return json(await submitIntakeClaim(req,a,key),status);
    }
    if(op.operationId==="chargeReceipt") return json(await chargeReceipt(a,args[0]),status);
    if(op.operationId==="checkout") {
      guard(key,"INVALID_REQUEST","Provide an idempotency key.",422);
      await transaction(db=>assertStripeCheckoutAllowed(db));
      return json(await checkout(a,args[0],data.quote_revision,{scope:a.id+":"+req.method+":"+path,key}),status);
    }
    const result=await transaction(async db=>{
      if(op.operationId==="reconcileStripeStatus") {
        guard(key,"INVALID_REQUEST","Provide an idempotency key.",422);
        return reconcileStripeStatus(db,a,hash(getCookie(req,"session")),{scope:a.id+":"+path,key,payload:data});
      }
      if(op.operationId==="startTask") await lockStaffControlSession(db,a,hash(getCookie(req,"session")));
      const run=()=>dispatch(db,a,args[0]??"",op.operationId,data,req);
      const scope=op.operationId==="confirmOcrCandidates"
        ?a.id+":"+path:a.id+":"+req.method+":"+path;
      if (key && op.operationId==="intakeItems") return parcelReceiptOnce(db,req,a,args[0],scope,key,data,run);
      if (op.operationId==="handover") {
        // Commit verified storage entries and refusal audit, but never cache
        // a blocked scan as success. All other errors retain normal rollback.
        try {
          return await (key?idempotent(db,scope,key,data,run):run());
        } catch (error) {
          if (error instanceof LegacyCustodyHold) return error;
          throw error;
        }
      }
      return key?idempotent(db,scope,key,data,run):run();
    });
    if (result instanceof LegacyCustodyHold) throw result;
    return json(result,status);
  } catch(e) {
    if(e instanceof Problem) {
      if(e.status===403 || ["INCOMPATIBLE_SAMPLES","SELF_REVIEW_FORBIDDEN","CATEGORY_ADMISSION_INCOMPLETE","REFERENCE_UNAVAILABLE","REFERENCE_RELEASE_REQUIRED","SIGNATURE_INVALID","PAYMENT_MODE_MISMATCH","PAYMENT_AMOUNT_MISMATCH","LAST_LOGIN_METHOD","IDENTITY_ALREADY_LINKED","EMAIL_CHANGE_CONFLICT","ACCOUNT_HAS_ACTIVE_OBLIGATIONS","RECOVERY_COOLDOWN_ACTIVE","LAUNCH_GATES_INCOMPLETE"].includes(e.code)) {
        await audit(pool,actor,"rejected_"+e.code.toLowerCase(),"http_request",null,{code:e.code,reason:e.message}).catch(()=>undefined);
      }
      const response=json({error:{code:e.code,message:e.message}},e.status);
      return isPrivatePublicRoute(path)?privateShareResponse(response):response;
    }
    if(e instanceof z.ZodError) {
      const res=json({error:{code:"INVALID_REQUEST",message:e.issues.map(x=>x.path.join(".")+": "+x.message).join("; ")}},422);
      return isPrivatePublicRoute(path)?privateShareResponse(res):res;
    }
    if(e instanceof Error && "code" in e && ["23505","23514","23503"].includes(String(e.code))) {
      const res=json({error:{code:"RECORD_CONFLICT",message:"This operation conflicts with an existing record or state."}},409);
      return isPrivatePublicRoute(path)?privateShareResponse(res):res;
    }
    const logPath=path.startsWith("/public/report-shares/")?"/public/report-shares/{token}":path.startsWith("/public/business-report-shares/")?"/public/business-report-shares/{token}":path.startsWith("/public/manual-quotes/")?"/public/manual-quotes/{token}":path.startsWith("/public/pay/")?"/public/pay/{token}":path;
    console.error("QC Warehouse request failed",req.method,logPath,e instanceof Error?{name:e.name,code:"code" in e?e.code:undefined}:undefined);
    const serverErr=json({error:{code:"SERVER_ERROR",message:"The operation failed. Retry or contact support."}},500);
    return isPrivatePublicRoute(path)?privateShareResponse(serverErr):serverErr;
  }
}

async function earlyExitRoutes(req:Request,path:string,actor:Actor|null):Promise<Response|null> {
  const method=req.method;
  const orderExitReqMatch=path.match(/^\/orders\/([a-f0-9-]{36})\/send-items\/exit-request$/i);
  if(method==="POST" && orderExitReqMatch) {
    return extraWrite(req,path,actor,preReportExitRequestSchema,(db,a,b)=>createPreReportExitRequest(db,a,idSchema.parse(orderExitReqMatch[1]),b),201);
  }
  if(method==="GET" && path==="/staff/exit-requests") {
    const a=actorRequired(actor);
    role(a,"warehouse_admin","super_admin");
    return privateJson(await transaction(async db=>listExitReviews(db,await requireLiveStaffSession(db,a.id,hash(getCookie(req,"session"))))));
  }
  const withdrawExitMatch=path.match(/^\/me\/exit-requests\/([a-f0-9-]{36})\/withdraw$/i);
  if(method==="POST" && withdrawExitMatch) {
    return extraWrite(req,path,actor,withdrawExitSchema,(db,a,b)=>withdrawExitRequest(db,a,idSchema.parse(withdrawExitMatch[1]),b));
  }
  const staffExitReviewMatch=path.match(/^\/staff\/exit-requests\/([a-f0-9-]{36})\/review$/i);
  if(method==="POST" && staffExitReviewMatch) {
    const id=idSchema.parse(staffExitReviewMatch[1]);
    return exitStaffWrite(req,path,actor,{operation:"review",id},(db,a,b)=>reviewPreReportExitRequest(db,a,id,b));
  }
  return null;
}

async function exitStaffWrite(req:Request,path:string,actor:Actor|null,
    target:{operation:"review"|"repack";id:string}|{operation:"pack"},
    run:(db:DB,actor:Actor,body:unknown)=>Promise<unknown>) {
  csrf(req);
  const a=actorRequired(actor),sessionHash=hash(getCookie(req,"session"));
  guard(a.kind==="staff","FORBIDDEN","Staff access required.",403);
  const key=idSchema.parse(req.headers.get("idempotency-key")),scope=a.id+":"+path;
  const raw=await input(req);
  const plan=target.operation==="pack"
    ?z.object({pre_report_exit_reason:z.string(),exit_request_id:z.string().uuid(),org_id:z.string().uuid()}).passthrough().parse(raw)
    :null;
  const body=target.operation==="review"?reviewPreReportExitSchema.parse(raw):plan??raw;
  const id=target.operation==="pack"?plan!.exit_request_id:target.id;
  const result=await transaction(async db=>{
    await lock(db,scope+":"+key);
    const current=()=>currentExitOperator(db,a,sessionHash,id,target.operation,plan?.org_id);
    const staff=await current();
    const receipt=await idempotent(db,scope,key,body,()=>run(db,staff,body));
    // A fresh operation can wait on more inventory, ticket or charge rows.
    // Roll it back if authority changed while waiting for those resources.
    await current();
    return receipt;
  });
  return privateJson(result,target.operation==="pack"?201:200);
}
