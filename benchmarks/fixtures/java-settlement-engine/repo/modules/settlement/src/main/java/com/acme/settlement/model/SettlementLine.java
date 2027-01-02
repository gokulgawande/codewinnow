package com.acme.settlement.model;

import java.math.BigDecimal;

public record SettlementLine(String batchId, BigDecimal netAmount) {}
