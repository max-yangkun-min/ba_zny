package auth

import (
	"errors"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/golang-jwt/jwt/v5"
)

// This public test fixture matches the Python SDK's mock LocalCasdoor key.
const mockLoginPrivatePEM = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCb6nW4wl662GDc
8fVgdbQp3iEaEXLlZKe/QFtwXRWjeZ3fCkV9uFOdPz2+oianuJkQJRr1FYv8qu30
bwrzV/q5m3WhumEFSQ4qH8T+53KCLpegv6z7VbZq5xqZKdord81qRUF9/Q5Z9UkE
DlApiFe22utYlfOTNrMf6QnDxVJqzP4EJOc2HDQAATfVS5h+CnEATD2fsR40hmmA
jpmlPihi/QUtREtslDB4lpGpkJrVXb7P9sCvI3RcDNKg8h2Y++jNY7kLGvfYAl5a
L+9VAiO7+u+w/5cbuu/I9bqcdThZ6xDLwBJfvDVFJ+gKWuU4lAzWlBIU+E9KdO0p
K//WEoenAgMBAAECggEAEtDfthVW40ubnO5iQ2rQ/EB/VCsI56AXEmCM6GmDZAAY
SkNuEXb+ODrak7fz3EfNyQIBV9Rq2WozX01LUAStEFsvff4FGWMwn2rIFk8OJaHD
0LVxBb/ZTNto/VTsrFQ/6PRErBSu97I/RosHp4t5smqG/mDSTVDLmy0/bW3RvWuh
XE6O4bRtWlHG1s9tR+4vc//ITz5sVJNwoQbxLWuFPOtfAeHFDg6H/tc311NvyZSl
/8gdIrinpf51OHZaS/+Fd0BkhMAtjPpcoLxst+UG/6Ag5ceIkv+kVwxopvRsReaN
XglFTCV7cWoNMEVYA+YopHhhUOfgBeWl4r8lZhqFkQKBgQDXcx4fNCNinBVSha+I
TfwfygtkMIosQKn05mXOM/sqhnzMGHL+3CTnbZ2+g7T5ojqH4S6HtP0IcStzJClg
h5aSwHH3BqiJ0Jk/pe6CaeR41dnZ8MVW3p3qjACWbGLMKtpl8L5oskRNzGq0k97v
T+wPMNgapZttQsK4qiH9/5QGfwKBgQC5Qtwlcjb+z6N7pGfZs1OCDK9YJ6CIqK1i
r/1JBO9lS7sJ0MlvhwdqA5XJ1zG5s7CcyBDsl/OoARTdJLEVz2cqhc/Po8XlyUQ7
o1uQcsd5e+SKHhTSZW/niL1ZKakfGs7rP8fHFjgOFxnBKQrTEqHSxYTh/33/dcp8
/PuQ9j/62QKBgA4enj+/Q/5nakJRPpK5Qae3rw1u3O9PgZPqMYvU/kXoMG+Tvp2T
Qdvk5CyjJw4hIqLbEBiWtOqDuCxAl3GbETQm5pEg35TAlfqE3l+vnuiIY1GUJOqv
hjvj1voEumjU+iEqKOBlpnJOzkNtWXPnkfng4pjEd64ubOJ7S+UAhevzAoGALnNF
H15zy4/kPawLHdqIpaLolAHbjmg8kPHvX8+M9qj2TI+88em5QiuD8wexwA39ylGf
bLLstMMQqCH7BKzsAQ1r/XPiuqqsIQfkfWNKAHu/4aGJNveYB0WRtDlt3g6qsvFa
9d/sThwcqQHRZPrW+DHuD3wv601tZ8lGiiI0CIECgYEAmOdM4OTjznbXBaO8qMhd
mfx3TPwCxLaz5KUqYOwfn/b0WQH8O1G/l4WTCgQfoavZ4drxoZxS5Vxn7RFPYAZd
JWmBO6ZCQD4xP/mmk0PhD7kFH13DPIpDL7qewa4C+k4QxZILlyIQJ42IyImJd7Ka
xBy2i3C5O4rv8v4twt0oLUw=
-----END PRIVATE KEY-----
`

func (cfg LoginConfig) MintMockLogin(user MockLoginUser) (*bladeauth.TokenSet, error) {
	if !cfg.OAuth.Mock {
		return nil, errors.New("mock authentication is disabled")
	}
	key, err := jwt.ParseRSAPrivateKeyFromPEM([]byte(mockLoginPrivatePEM))
	if err != nil {
		return nil, err
	}
	const ttl = 7 * 24 * 60 * 60
	now := time.Now().Unix()
	claims := jwt.MapClaims{
		"sub": user.Claims.Sub, "iss": "mock://local-casdoor", "aud": cfg.OAuth.ClientID,
		"iat": now, "exp": now + ttl,
	}
	for field, value := range user.profile {
		claims[field] = value
	}
	if user.profile == nil {
		// The SDK default user has no YAML profile.
		claims["email"] = user.Claims.Email
		claims["name"] = user.Claims.Name
		claims["preferred_username"] = user.Claims.PreferredUsername
		claims["roles"] = user.Claims.Roles
	}
	if user.Claims.IsAdmin != nil && *user.Claims.IsAdmin {
		claims["is_admin"] = true
	}
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	token.Header["kid"] = "blade-auth-client-mock"
	accessToken, err := token.SignedString(key)
	if err != nil {
		return nil, err
	}
	return &bladeauth.TokenSet{
		AccessToken: accessToken, RefreshToken: "blade-auth-client-mock-refresh-token:" + user.Claims.Sub,
		ExpiresIn: ttl,
	}, nil
}
