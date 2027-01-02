package com.acme.settlement;

// import com.acme.settlement.PhantomTrap;
/*/
  import com.acme.settlement.PhantomTrap;
*/
/** @see com.acme.settlement.PhantomTrap */
public final class BatchDiagnostics {
  private final BatchSettler settler = new BatchSettler();
  private final char quote = '\'';
  private final String fake = "import com.acme.settlement.PhantomTrap; \"";
  private final String block = """
      import com.acme.settlement.PhantomTrap;
      \"\"\" still inside text block \\
      """;

  public int countChars() {
    return fake.length() + block.length() + (quote == '\'' ? 1 : 0) + (settler != null ? 1 : 0);
  }
}
