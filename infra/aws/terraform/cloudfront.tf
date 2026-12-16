# CloudFront HTTPS API endpoint (default *.cloudfront.net domain).
#
#   Browser / GitHub Pages storefront
#       -> https://<distribution>.cloudfront.net  (TLS terminated by CloudFront)
#       -> HTTP :80  origin = manager EIP public DNS (ec2-x-x-x-x.<region>.compute.amazonaws.com)
#       -> manager SG allows port 80 from CloudFront's origin-facing prefix list
#       -> HAProxy :80 -> workload nodes :30080 (NGINX Gateway Fabric NodePort)
#       -> ecommerce-gateway service
#
# Caching is disabled (cache policy TTL 0) and every method/header/query/cookie is
# forwarded (origin request policy allViewer + all cookies + all query strings) so
# API GET/POST/OPTIONS and CORS preflights behave exactly as if called directly.
# 5xx error caching is disabled (min TTL 0) so a manager/API restart is not hidden
# behind cached errors.

resource "aws_cloudfront_cache_policy" "api" {
  name        = "${local.name_prefix}-api-no-cache"
  comment     = "No caching for the API: TTLs are 0 so every request is forwarded to the manager origin."
  default_ttl = 0
  min_ttl     = 0
  max_ttl     = 0

  parameters_in_cache_key_and_forwarded_to_origin {
    cookies_config {
      cookie_behavior = "none"
    }

    headers_config {
      header_behavior = "none"
    }

    query_strings_config {
      query_string_behavior = "none"
    }

    enable_accept_encoding_gzip   = false
    enable_accept_encoding_brotli = false
  }
}

resource "aws_cloudfront_origin_request_policy" "api" {
  name    = "${local.name_prefix}-api-all-viewer"
  comment = "Forward all viewer headers, cookies and query strings to the manager origin."

  cookies_config {
    cookie_behavior = "all"
  }

  headers_config {
    header_behavior = "allViewer"
  }

  query_strings_config {
    query_string_behavior = "all"
  }
}

resource "aws_cloudfront_distribution" "api" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "${local.name_prefix} API: CloudFront HTTPS -> manager EIP HTTP:80 -> HAProxy -> NGF NodePort 30080"
  http_version        = "http2and3"
  price_class         = var.cloudfront_price_class
  wait_for_deployment = true

  origin {
    # EIP public DNS name (resolves to the Elastic IP; IPv4 only).
    domain_name = aws_eip.manager.public_dns
    origin_id   = local.cloudfront_origin_id

    connection_attempts = 3
    connection_timeout  = 10

    custom_origin_config {
      http_port                = 80
      https_port               = 443
      origin_protocol_policy   = "http-only"
      origin_ssl_protocols     = ["TLSv1.2"]
      origin_read_timeout      = 30
      origin_keepalive_timeout = 5
    }
  }

  default_cache_behavior {
    target_origin_id         = local.cloudfront_origin_id
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = aws_cloudfront_cache_policy.api.id
    origin_request_policy_id = aws_cloudfront_origin_request_policy.api.id
    compress                 = false
  }

  # Do not cache origin errors (default error caching otherwise hides restarts
  # and transient 5xx responses for several seconds). No custom error pages:
  # CloudFront's default error body keeps the real status code visible.
  custom_error_response {
    error_code            = 500
    error_caching_min_ttl = 0
  }

  custom_error_response {
    error_code            = 502
    error_caching_min_ttl = 0
  }

  custom_error_response {
    error_code            = 503
    error_caching_min_ttl = 0
  }

  custom_error_response {
    error_code            = 504
    error_caching_min_ttl = 0
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  # Default CloudFront certificate (https://<distribution>.cloudfront.net).
  # minimum_protocol_version can only be set with a custom certificate, so it is
  # intentionally omitted; CloudFront's default security policy applies.
  viewer_certificate {
    cloudfront_default_certificate = true
  }

  tags = {
    Name = "${local.name_prefix}-api-cf"
  }

  depends_on = [
    aws_eip_association.manager,
    aws_instance.manager,
    aws_vpc_security_group_ingress_rule.manager_http_cloudfront,
  ]
}
