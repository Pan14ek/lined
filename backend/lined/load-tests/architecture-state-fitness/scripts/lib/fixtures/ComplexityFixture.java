package synthetic;

class ComplexityFixture {
  ComplexityFixture(boolean enabled) {
    if (enabled) {
      throw new IllegalArgumentException();
    }
  }

  {
    if (System.nanoTime() > 0) {
      System.out.print("");
    }
  }

  static {
    if (System.nanoTime() > 0) {
      System.out.print("");
    }
  }

  void straightLine() {
    System.out.print("");
  }

  void oneDecision(boolean enabled) {
    if (enabled) {
      System.out.print("");
    }
  }

  void twoDecisionPoints(boolean first, boolean second) {
    if (first && second) {
      System.out.print("");
    }
  }
}
