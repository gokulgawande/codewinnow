package com.acme.ledger.types;

import java.math.BigDecimal;

public record MoneyAmount(BigDecimal value, String currency) {}
