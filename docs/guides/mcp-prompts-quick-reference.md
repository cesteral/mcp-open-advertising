# MCP Prompts Quick Reference

MCP Prompts are **on-demand workflow guides** an AI agent fetches (`prompts/get`) when it needs step-by-step instructions for a complex operation. Unlike tool definitions, which a client loads with `tools/list`, a prompt's body costs no context until it is requested.

The names below are taken from each server's `src/mcp-server/prompts/` and match the `prompts` lists in [`registry.json`](../../registry.json), which CI checks against the running servers (`pnpm run check:registry-runtime`). Prompt text may only name registered tools, prompts and resources (`scripts/lib/prompt-tool-references.test.mjs`).

## Fleet-wide Prompts

Every server registers these two from `@cesteral/shared` (`utils/mcp/cross-platform-prompts.ts`), so they render the same text on every server.

| Prompt                                  | Description                                                                                                                                          | Arguments                                                               |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `cross_platform_campaign_setup`         | Coordinated multi-platform campaign setup: platform selection, budget allocation, each platform's money unit, naming conventions, and phased launch. | `totalBudget` (optional); `objective` (optional); `currency` (optional) |
| `cross_platform_performance_comparison` | Compare performance across platforms: per-tool date formats, metric and currency normalization, and budget reallocation.                             | `dateRange` (optional)                                                  |

## Prompts by Server

### dbm-mcp (4 + 2 fleet-wide)

| Prompt                                     | Description                                                                                                                                                                                                | Arguments                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `dbm_custom_query_workflow`                | Step-by-step guide for building custom Bid Manager queries with the dbm_run_custom_query tool.                                                                                                             | `advertiserId` (required); `queryGoal` (optional)                      |
| `dbm_pacing_performance_analysis_workflow` | Step-by-step guide for DV360 pacing assessment and performance deep-dive: check delivery pacing, analyze CPM/CTR/CPA/ROAS, identify historical trends, and recommend bid/budget adjustments via dv360-mcp. | `campaignId` (required); `advertiserId` (required); `focus` (optional) |
| `dbm_tool_schema_exploration_workflow`     | Step-by-step workflow for exploring available MCP tools, prompts, and resources with minimal context usage.                                                                                                | `serverFocus` (optional); `objective` (optional)                       |
| `dbm_troubleshoot_report`                  | Diagnostic workflow for debugging failed Bid Manager queries and common issues.                                                                                                                            | `errorMessage` (optional); `queryType` (optional)                      |

### dv360-mcp (11 + 2 fleet-wide)

| Prompt                                   | Description                                                                                                                                                                                                            | Arguments                                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `dv360_budget_reallocation_workflow`     | Guide for reallocating budget across insertion orders and line items based on performance data. Includes performance analysis, reallocation formulas, and execution steps with DV360-specific constraints.             | `advertiserId` (required); `campaignId` (optional)                                                            |
| `dv360_bulk_operations_workflow`         | Step-by-step guide for DV360 bulk operations: batch create entities, batch update with updateMask, batch status changes, and batch bid adjustments. Covers safety checks, partial failure handling, and verification.  | `advertiserId` (required); `operation` (optional)                                                             |
| `dv360_creative_upload_workflow`         | Step-by-step guide for creating DV360 display and video creatives.                                                                                                                                                     | `advertiserId` (required)                                                                                     |
| `dv360_custom_bidding_workflow`          | Step-by-step guide for DV360 custom bidding: create algorithms, upload scripts, manage rules, check model readiness, and assign to line items.                                                                         | `advertiserId` (required); `algorithmType` (optional)                                                         |
| `dv360_entity_activation_workflow`       | Safe step-by-step guide for activating DV360 entities in the correct order: validate budgets, activate Insertion Orders first, then Line Items, then Campaign. Includes pre-flight checks and rollback guidance.       | `advertiserId` (required); `campaignId` (required)                                                            |
| `dv360_entity_duplication_workflow`      | Step-by-step guide for duplicating DV360 entities (campaigns, insertion orders, line items). Line items use DV360's native lineItems:duplicate via dv360_duplicate_entity; campaigns use the get-then-create pattern.  | `advertiserId` (required); `entityType` (required); `sourceEntityId` (optional); `includeChildren` (optional) |
| `dv360_entity_update_execution_workflow` | Step-by-step execution workflow for safe DV360 entity updates using schema-first validation and updateMask discipline.                                                                                                 | `advertiserId` (required); `entityType` (required); `changeGoal` (optional)                                   |
| `dv360_full_campaign_setup_workflow`     | Step-by-step guide for creating a complete DV360 campaign structure including campaign, insertion order, line items, and optional targeting. Includes validation rules, common pitfalls, and troubleshooting guidance. | `advertiserId` (required); `includeTargeting` (optional)                                                      |
| `dv360_targeting_management_workflow`    | Step-by-step guide for managing DV360 targeting options: discover available types, create assignments, audit configurations, and delete options. Covers geo, audience, device, content, and all 50 targeting types.    | `advertiserId` (required); `parentType` (optional); `goal` (optional)                                         |
| `dv360_tool_schema_exploration`          | Step-by-step workflow for exploring available DV360 MCP tools, prompts, and resources with minimal context usage.                                                                                                      | `objective` (optional)                                                                                        |
| `dv360_troubleshoot_underdelivery`       | Step-by-step guide for diagnosing and fixing underdelivering campaigns or line items in DV360. Covers pacing analysis, configuration checks, targeting review, and corrective actions.                                 | `advertiserId` (required); `entityType` (optional); `entityId` (optional)                                     |

### ttd-mcp (9 + 2 fleet-wide)

| Prompt                             | Description                                                                                                                                                                                                                                            | Arguments                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `ttd_bulk_operations_workflow`     | Step-by-step guide for TTD bulk operations: batch create/update campaigns and ad groups, batch status changes, archive entities, batch bid adjustments, and GraphQL bulk jobs. Covers partial-PUT updates, partial failure handling, and verification. | `advertiserId` (required); `operation` (optional) |
| `ttd_campaign_setup_workflow`      | Step-by-step workflow for creating a complete TTD campaign hierarchy (Advertiser → Campaign → Ad Group → Ad).                                                                                                                                          | `advertiserId` (required)                         |
| `ttd_creative_upload_workflow`     | Step-by-step guide for creating The Trade Desk creatives and attaching them to ad groups.                                                                                                                                                              | —                                                 |
| `ttd_entity_duplication_workflow`  | Step-by-step guide for duplicating TTD entities (campaigns, ad groups, ads, creatives) using the get-then-create pattern — covers A/B testing, scaling to new markets, and campaign templating.                                                        | `entityType` (required); `entityId` (required)    |
| `ttd_entity_update_workflow`       | Step-by-step guide for safely updating TTD entities with partial PUTs: send only the fields that change. Covers advertisers, campaigns, ad groups, creatives and conversion trackers.                                                                  | `entityType` (required); `entityId` (required)    |
| `ttd_report_generation_workflow`   | Step-by-step workflow for generating async reports via TTD MyReports API, including dimension/metric selection and common report patterns.                                                                                                             | `advertiserId` (required)                         |
| `ttd_targeting_discovery_workflow` | Step-by-step guide for researching and configuring TTD ad group targeting — covers site lists, bid lists, geo segments, audience targeting, and private marketplace deals.                                                                             | `advertiserId` (required); `goal` (optional)      |
| `ttd_tool_schema_exploration`      | Step-by-step workflow for exploring available TTD MCP tools, prompts, and resources with minimal context usage.                                                                                                                                        | `objective` (optional)                            |
| `ttd_troubleshoot_entity`          | Diagnostic workflow for troubleshooting common TTD entity creation, update, and delivery errors.                                                                                                                                                       | `entityType` (required)                           |

### gads-mcp (9 + 2 fleet-wide)

| Prompt                              | Description                                                                                                                                                                                                                     | Arguments                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `gads_bulk_operations_workflow`     | Step-by-step guide for Google Ads bulk operations: batch mutate (create+update+remove), batch status changes, batch bid adjustments, and entity removal. Covers atomic vs partial failure, micros conversion, and verification. | `customerId` (required); `operation` (optional)                               |
| `gads_campaign_setup_workflow`      | Step-by-step workflow for creating a complete Google Ads Search campaign (Budget → Campaign → Ad Group → Ads → Keywords).                                                                                                       | `customerId` (required)                                                       |
| `gads_creative_upload_workflow`     | Step-by-step guide for creating Google Ads responsive display ads and video creatives.                                                                                                                                          | `customerId` (required)                                                       |
| `gads_entity_duplication_workflow`  | Step-by-step guide for duplicating Google Ads entities: campaigns with gads_duplicate_entity (dry run first, budget handled atomically), ad groups, ads and keywords by reading the source and creating a copy.                 | `customerId` (required); `entityType` (required); `sourceEntityId` (required) |
| `gads_entity_update_workflow`       | Step-by-step guide for safely updating Google Ads entities. Covers the read-then-update pattern with explicit updateMask for campaigns, adGroups, ads, keywords, campaignBudgets, and assets.                                   | `customerId` (required); `entityType` (required); `entityId` (required)       |
| `gads_gaql_reporting_workflow`      | Step-by-step workflow for querying Google Ads performance data via GAQL, including common query patterns, field selection, and filtering.                                                                                       | `customerId` (required)                                                       |
| `gads_targeting_discovery_workflow` | Step-by-step guide for discovering and analyzing Google Ads targeting segments via GAQL. Covers audience, keyword, geographic, and device targeting, plus performance insights by segment.                                      | `customerId` (required); `campaignId` (optional)                              |
| `gads_tool_schema_exploration`      | Step-by-step workflow for exploring available Google Ads MCP tools, prompts, and resources with minimal context usage.                                                                                                          | `objective` (optional)                                                        |
| `gads_troubleshoot_entity`          | Step-by-step diagnostic workflow for troubleshooting Google Ads entity errors and common issues.                                                                                                                                | `entityType` (optional); `errorMessage` (optional)                            |

### meta-mcp (9 + 2 fleet-wide)

| Prompt                              | Description                                                                                                                                                                                                          | Arguments                                           |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `meta_bulk_operations_workflow`     | Step-by-step guide for Meta Ads bulk operations: batch create entities, batch update entities, batch status changes, and batch bid adjustments. Covers partial failure handling and verification.                    | `adAccountId` (required); `operation` (optional)    |
| `meta_campaign_setup_workflow`      | Step-by-step guide for creating a complete Meta Ads campaign structure (Campaign > Ad Set > Ad Creative > Ad).                                                                                                       | `adAccountId` (required)                            |
| `meta_creative_upload_workflow`     | Step-by-step guide for uploading creative assets and creating Meta Ads creatives (images and videos).                                                                                                                | `adAccountId` (required); `creativeType` (optional) |
| `meta_entity_duplication_workflow`  | Step-by-step guide for duplicating Meta Ads campaigns, ad sets, and ads using meta_duplicate_entity — covers A/B testing, scaling, and common patterns.                                                              | `entityType` (required); `entityId` (required)      |
| `meta_entity_update_workflow`       | Step-by-step guide for safely updating Meta Ads entities: fetch current state, build partial update payload, execute update, and verify changes. Covers campaigns, ad sets, ads, ad creatives, and custom audiences. | `entityType` (required); `entityId` (required)      |
| `meta_insights_reporting_workflow`  | Guide for querying Meta Ads performance insights with breakdowns and attribution.                                                                                                                                    | `adAccountId` (required); `entityLevel` (optional)  |
| `meta_targeting_discovery_workflow` | Step-by-step guide for researching Meta Ads audiences: search interests, browse categories, build targeting specs, and estimate reach before ad set creation.                                                        | `adAccountId` (required); `goal` (optional)         |
| `meta_tool_schema_exploration`      | Guide for discovering and understanding Meta MCP tools, resources, and schemas.                                                                                                                                      | `objective` (optional)                              |
| `meta_troubleshoot_entity`          | Diagnostic workflow for troubleshooting Meta Ads entity issues.                                                                                                                                                      | `entityType` (required); `entityId` (required)      |

### linkedin-mcp (9 + 2 fleet-wide)

| Prompt                                  | Description                                                                                                                                                                                        | Arguments                                                                  |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `linkedin_analytics_reporting_workflow` | Guide for querying LinkedIn Ads analytics with pivots, time granularities, and breakdowns.                                                                                                         | `adAccountUrn` (required); `pivot` (optional)                              |
| `linkedin_bulk_operations_workflow`     | Guide for performing bulk create, update, and status operations on LinkedIn Ads entities.                                                                                                          | `adAccountUrn` (required); `operation` (optional)                          |
| `linkedin_campaign_setup_workflow`      | Step-by-step guide for creating a complete LinkedIn Ads campaign structure (Campaign Group > Campaign > Creative).                                                                                 | `adAccountUrn` (required); `includeTargeting` (optional)                   |
| `linkedin_creative_upload_workflow`     | Step-by-step guide for uploading images and creating LinkedIn Sponsored Content creatives.                                                                                                         | `adAccountUrn` (required)                                                  |
| `linkedin_entity_duplication_workflow`  | Step-by-step guide for duplicating LinkedIn Ads campaign groups, campaigns, creatives and conversion rules using linkedin_duplicate_entity — covers A/B testing, scaling, and common patterns.     | `entityType` (required); `adAccountUrn` (optional); `entityUrn` (required) |
| `linkedin_entity_update_workflow`       | Step-by-step guide for safely updating LinkedIn Ads entities using PATCH semantics with URN-based IDs. Covers campaign groups, campaigns, creatives, and conversion rules.                         | `entityType` (required); `adAccountUrn` (optional); `entityUrn` (required) |
| `linkedin_targeting_discovery_workflow` | Step-by-step guide for researching LinkedIn audiences: list the facets, find the values inside them, build targeting criteria, count the audience, and forecast delivery before campaign creation. | `adAccountUrn` (required); `goal` (optional)                               |
| `linkedin_tool_schema_exploration`      | Guide for discovering and understanding LinkedIn MCP tools, resources, and schemas.                                                                                                                | `objective` (optional)                                                     |
| `linkedin_troubleshoot_entity`          | Diagnostic workflow for troubleshooting LinkedIn Ads entity issues.                                                                                                                                | `entityType` (required); `entityUrn` (required)                            |

### tiktok-mcp (9 + 2 fleet-wide)

| Prompt                                | Description                                                                                                                                                                                               | Arguments                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `tiktok_bulk_operations_workflow`     | Guide for performing bulk create, update, and status operations on TikTok Ads entities.                                                                                                                   | `advertiserId` (required); `entityType` (optional)                        |
| `tiktok_campaign_setup_workflow`      | Step-by-step guide for creating a complete TikTok Ads campaign structure (Campaign > Ad Group > Ad).                                                                                                      | `advertiserId` (required); `objective` (optional)                         |
| `tiktok_creative_upload_workflow`     | Step-by-step guide for uploading creative assets and creating TikTok Ads creatives.                                                                                                                       | `advertiserId` (required); `creativeType` (optional)                      |
| `tiktok_entity_duplication_workflow`  | Step-by-step guide for duplicating TikTok Ads campaigns, ad groups, and ads client-side (get + create; TikTok has no copy endpoint) — covers A/B testing, scaling, and common patterns.                   | `entityType` (required); `entityId` (required); `advertiserId` (required) |
| `tiktok_entity_update_workflow`       | Step-by-step guide for safely updating TikTok Ads entities — covers field updates vs status changes (separate endpoints), budget values in account currency, and verification.                            | `entityType` (required); `entityId` (required); `advertiserId` (required) |
| `tiktok_reporting_workflow`           | Guide for submitting and retrieving TikTok Ads async reports with dimensions, metrics, and breakdowns.                                                                                                    | `advertiserId` (required); `reportLevel` (optional)                       |
| `tiktok_targeting_discovery_workflow` | Step-by-step guide for researching TikTok audiences: search geo and ISP targeting tags, browse official targeting metadata, build targeting configs, and estimate audience size before ad group creation. | `advertiserId` (required); `goal` (optional)                              |
| `tiktok_tool_schema_exploration`      | Guide for discovering and understanding TikTok MCP tools, resources, and schemas.                                                                                                                         | `objective` (optional)                                                    |
| `tiktok_troubleshoot_entity`          | Diagnostic workflow for troubleshooting TikTok Ads entity issues.                                                                                                                                         | `entityType` (required); `entityId` (required); `advertiserId` (required) |

### cm360-mcp (8 + 2 fleet-wide)

| Prompt                               | Description                                                                         | Arguments                                         |
| ------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------- |
| `cm360_bulk_operations_workflow`     | Guide for batch operations on CM360 entities.                                       | `profileId` (required); `operation` (optional)    |
| `cm360_campaign_setup_workflow`      | Step-by-step guide for creating a complete CM360 campaign structure.                | `profileId` (required); `advertiserId` (required) |
| `cm360_entity_update_workflow`       | Safe entity update workflow for CM360 (PATCH semantics — send only changed fields). | `entityType` (required); `entityId` (required)    |
| `cm360_floodlight_workflow`          | Guide for setting up CM360 Floodlight conversion tracking.                          | `profileId` (required); `advertiserId` (required) |
| `cm360_reporting_workflow`           | Guide for generating async CM360 reports.                                           | `profileId` (required)                            |
| `cm360_targeting_discovery_workflow` | Guide for browsing CM360 targeting options.                                         | `profileId` (required)                            |
| `cm360_tool_schema_exploration`      | Guide for discovering and understanding CM360 MCP tools, resources, and schemas.    | `objective` (optional)                            |
| `cm360_troubleshoot_entity`          | Diagnostic workflow for troubleshooting CM360 entity issues.                        | `entityType` (required); `entityId` (required)    |

### snapchat-mcp (8 + 2 fleet-wide)

| Prompt                                  | Description                                                                                                                                                                        | Arguments                                                                |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `snapchat_bulk_operations_workflow`     | Guide for performing bulk create, update, and status operations on Snapchat Ads entities.                                                                                          | `adAccountId` (required); `entityType` (optional)                        |
| `snapchat_campaign_setup_workflow`      | Step-by-step guide for creating a complete Snapchat Ads campaign structure (Campaign > Ad Squad > Ad).                                                                             | `adAccountId` (required); `objective` (optional)                         |
| `snapchat_creative_upload_workflow`     | Step-by-step guide for uploading creative assets and creating Snapchat Ads creatives.                                                                                              | `adAccountId` (required); `creativeType` (optional)                      |
| `snapchat_entity_update_workflow`       | Step-by-step guide for safely updating Snapchat Ads entities — covers field updates vs status changes (separate endpoints), budget values in account currency, and verification.   | `entityType` (required); `entityId` (required); `adAccountId` (required) |
| `snapchat_reporting_workflow`           | Guide for pulling Snapchat Ads stats: metric fields, entity-level splits, and geo/demographic/device breakdowns (report_dimension).                                                | `adAccountId` (required); `dimensionType` (optional)                     |
| `snapchat_targeting_discovery_workflow` | Step-by-step guide for researching Snapchat audiences: search interest categories, browse behaviors, build targeting configs, and estimate audience size before ad group creation. | `adAccountId` (required); `goal` (optional)                              |
| `snapchat_tool_schema_exploration`      | Guide for discovering and understanding Snapchat MCP tools, resources, and schemas.                                                                                                | `objective` (optional)                                                   |
| `snapchat_troubleshoot_entity`          | Diagnostic workflow for troubleshooting Snapchat Ads entity issues.                                                                                                                | `entityType` (required); `entityId` (required); `adAccountId` (required) |

### sa360-mcp (5 + 2 fleet-wide)

| Prompt                                  | Description                                                                                        | Arguments                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `sa360_conversion_upload_workflow`      | Guide for uploading offline conversions to SA360 via legacy v2 API.                                | `agencyId` (required); `advertiserId` (required) |
| `sa360_cross_engine_reporting_workflow` | Guide for unified cross-engine reporting across Google Ads, Microsoft Ads, Yahoo Japan, and Baidu. | `customerId` (required)                          |
| `sa360_query_language_workflow`         | Guide for writing SA360 query language queries.                                                    | `customerId` (required)                          |
| `sa360_tool_schema_exploration`         | Guide for discovering and understanding SA360 MCP tools, resources, and schemas.                   | `objective` (optional)                           |
| `sa360_troubleshoot_entity`             | Diagnostic workflow for troubleshooting SA360 reporting and conversion issues.                     | `issue` (optional)                               |

### pinterest-mcp (9 + 2 fleet-wide)

| Prompt                                   | Description                                                                                                                                                                                                       | Arguments                                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `pinterest_bulk_operations_workflow`     | Guide for bulk create, update, status and bid operations on Pinterest Ads entities.                                                                                                                               | `adAccountId` (required); `entityType` (optional)                        |
| `pinterest_campaign_setup_workflow`      | Step-by-step guide for creating a complete Pinterest Ads campaign structure (Campaign > Ad Group > Ad).                                                                                                           | `adAccountId` (required); `objective` (optional)                         |
| `pinterest_creative_upload_workflow`     | Step-by-step guide for turning a video or image into a Pinterest ad: upload the video, create the Pin, then create the ad that promotes it by pin_id. Image Pins reference a hosted image URL and need no upload. | `adAccountId` (required)                                                 |
| `pinterest_entity_duplication_workflow`  | Step-by-step guide for duplicating a Pinterest Ads campaign with pinterest_duplicate_entity: only campaigns can be copied, the copy is always created PAUSED, and ad groups and ads are not copied.               | `entityType` (required); `entityId` (required); `adAccountId` (required) |
| `pinterest_entity_update_workflow`       | Step-by-step guide for safely updating Pinterest Ads entities — covers field updates vs status changes (separate endpoints), budget values in account currency, and verification.                                 | `entityType` (required); `entityId` (required); `adAccountId` (required) |
| `pinterest_reporting_workflow`           | Guide for Pinterest Ads async reports: report types, columns, granularity, targeting breakdowns and date-range limits.                                                                                            | `adAccountId` (required); `reportType` (optional)                        |
| `pinterest_targeting_discovery_workflow` | Step-by-step guide for researching Pinterest audiences: search and browse targeting options, build an ad group targeting_spec, and estimate audience size before ad group creation.                               | `adAccountId` (required); `goal` (optional)                              |
| `pinterest_tool_schema_exploration`      | Guide for discovering and understanding Pinterest MCP tools, resources, and schemas.                                                                                                                              | `objective` (optional)                                                   |
| `pinterest_troubleshoot_entity`          | Diagnostic workflow for troubleshooting Pinterest Ads entity issues.                                                                                                                                              | `entityType` (required); `entityId` (required); `adAccountId` (required) |

### amazon-dsp-mcp (8 + 2 fleet-wide)

| Prompt                                   | Description                                                                                                                                                          | Arguments                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `amazon_dsp_bulk_operations_workflow`    | Guide for performing bulk create, update, and status operations on Amazon DSP entities (Unified API).                                                                | `profileId` (required); `accountId` (optional); `entityType` (optional)                        |
| `amazon_dsp_campaign_setup_workflow`     | Step-by-step guide for creating a complete Amazon DSP campaign structure on the Unified API (Order > Line Item > Target / Creative Association > Creative).          | `profileId` (required); `accountId` (optional)                                                 |
| `amazon_dsp_creative_upload_workflow`    | Step-by-step guide for uploading a video asset and creating an Amazon DSP video ad (Unified API) linked to a line item.                                              | `profileId` (required); `accountId` (optional)                                                 |
| `amazon_dsp_entity_duplication_workflow` | Step-by-step guide for duplicating Amazon DSP orders, line items and creatives using amazon_dsp_duplicate_entity — covers A/B testing, scaling, and common patterns. | `entityType` (required); `entityId` (required); `profileId` (required); `accountId` (optional) |
| `amazon_dsp_entity_update_workflow`      | Step-by-step guide for safely updating Amazon DSP entities on the Unified API — field updates vs status changes, Unified budget shape, and verification.             | `entityType` (required); `entityId` (required); `profileId` (required); `accountId` (optional) |
| `amazon_dsp_reporting_workflow`          | Guide for submitting and retrieving AmazonDsp Ads async reports with dimensions, metrics, and breakdowns.                                                            | `accountId` (optional); `reportType` (optional)                                                |
| `amazon_dsp_tool_schema_exploration`     | Guide for discovering and understanding AmazonDsp MCP tools, resources, and schemas.                                                                                 | `objective` (optional)                                                                         |
| `amazon_dsp_troubleshoot_entity`         | Diagnostic workflow for troubleshooting Amazon DSP entity issues (Unified API).                                                                                      | `entityType` (required); `entityId` (required); `profileId` (required); `accountId` (optional) |

### msads-mcp (5 + 2 fleet-wide)

| Prompt                           | Description                                                                  | Arguments                                         |
| -------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------- |
| `msads_bulk_operations_workflow` | Guide for performing bulk operations in Microsoft Advertising.               | —                                                 |
| `msads_campaign_setup_workflow`  | Step-by-step guide for creating a complete Microsoft Advertising campaign.   | `accountId` (required); `campaignType` (optional) |
| `msads_google_import_workflow`   | Guide for importing campaigns from Google Ads into Microsoft Advertising.    | `googleAccountId` (required)                      |
| `msads_reporting_workflow`       | Guide for running Microsoft Advertising reports (blocking and non-blocking). | `accountId` (required)                            |
| `msads_troubleshoot_entity`      | Troubleshoot issues with Microsoft Advertising entities.                     | `entityType` (required); `entityId` (required)    |

## When to Use Prompts

### Use Prompts For:

- **Multi-step workflows** requiring specific ordering
  - Example: Campaign → IO → Line Items (must be sequential)

- **Platform-specific quirks** that AI agents might not know
  - Example: DV360 campaigns can't be DRAFT, but IOs must be DRAFT

- **Validation gates** between workflow steps
  - Example: "Save campaignId from Step 2 for use in Step 3"

- **Complex troubleshooting** sequences
  - Example: "If error X, check Y, then try Z"

- **Cross-platform coordination**
  - Example: Compare performance across all platforms and reallocate budget

### Don't Use Prompts For:

- **Simple operations** - Tool description is sufficient
  - Example: "Get a single entity" - just use `get_entity` tool

- **Reference documentation** - Use MCP Resources instead
  - Example: "What fields does Campaign have?" → `entity-schema://dv360/campaign`

- **Operations AI can figure out** from tool descriptions alone
  - Example: "List all campaigns" - obvious from `list_entities` tool
