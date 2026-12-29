import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
public class TestPwd {
  public static void main(String[] args) {
    BCryptPasswordEncoder enc = new BCryptPasswordEncoder();
    String hash = "$2a$10$DI3mXRBOifsNjpFlpRT2.eyZDZQENIiAy/5AM8MXNdwovSWcq.bJ.";
    System.out.println("MATCH=" + enc.matches("admin@123", hash));
    System.out.println("NEW=" + enc.encode("admin@123"));
  }
}