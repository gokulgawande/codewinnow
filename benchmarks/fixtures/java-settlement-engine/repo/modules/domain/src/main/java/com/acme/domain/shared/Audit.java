package com.acme.domain.shared;

public final class Audit {
  public String recordEvent(String code) {
    return "audit:" + code;
  }
}
